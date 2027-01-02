import { assertEntityId, hasCtrlChar } from "./constants.core.js";
import { assertClosedKeys, decodeStruct } from "./decode.core.js";
import { contractFail } from "./diagnostics.core.js";
import { isValidJcsValueCore } from "./jcs.core.js";
import { fromEntries, isArrayOf, isJcsObject, objectEntries, pickOneOf } from "./record.core.js";
import type { RegistryColumnType, RegistryFieldClass } from "./system.types.js";
import type { JcsObject, JcsValue, SchemaLiteral, SchemaMeta, SchemaMetaMap, SchemaNode, SchemaPrimitiveKind } from "./wire.types.js";

export type SchemaDecodeFail = (remedy: string) => never;

const SCHEMA_PRIMITIVES: readonly SchemaPrimitiveKind[] = ["string", "int", "number", "boolean"];
const META_BOOL_KEYS: readonly ("pii" | "secret" | "volatile" | "noise" | "indexed")[] = ["pii", "secret", "volatile", "noise", "indexed"];
const MAX_SCHEMA_DEPTH = 64;
const SCHEMA_KINDS: readonly SchemaNode["kind"][] = [
  "primitive",
  "enum",
  "literal",
  "array",
  "object",
  "optional",
  "nullable",
  "io_reply",
  "opaque",
];

const isSchemaLit = (item: JcsValue): item is SchemaLiteral =>
  typeof item === "string" || typeof item === "number" || typeof item === "boolean";

export function decodeSchemaMetaMapCore(
  raw: JcsValue | undefined,
  label = "meta_tags",
  fail: SchemaDecodeFail = contractFail,
): SchemaMetaMap | undefined {
  if (raw === undefined) return undefined;
  if (!isJcsObject(raw)) return fail(`${label} must be an object of string, number, or boolean values`);
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of objectEntries(raw)) {
    if (key === "__proto__") return fail(`${label}.__proto__ is forbidden`);
    if (!isSchemaLit(value)) return fail(`${label}.${key} must be string, number, or boolean`);
    out[key] = value;
  }
  return out;
}

const decodeMeta = (raw: JcsValue | undefined, label: string, fail: SchemaDecodeFail): SchemaMeta => {
  if (raw === undefined) return {};
  if (!isJcsObject(raw)) return fail(`${label} meta must be an object`);
  assertClosedKeys(raw, ["pii", "secret", "volatile", "noise", "indexed", "ref_cell", "doc", "tags"], `${label} meta`);
  const meta: { -readonly [K in keyof SchemaMeta]: SchemaMeta[K] } = {};
  for (const key of META_BOOL_KEYS) {
    const value = raw[key];
    if (value !== undefined) {
      if (typeof value !== "boolean") return fail(`${label} meta.${key} must be boolean`);
      meta[key] = value;
    }
  }
  for (const key of ["ref_cell", "doc"] as const) {
    const value = raw[key];
    if (value !== undefined) {
      if (typeof value !== "string") return fail(`${label} meta.${key} must be a string`);
      meta[key] = value;
    }
  }
  const tags = decodeSchemaMetaMapCore(raw["tags"], `${label} meta.tags`, fail);
  if (tags !== undefined) meta.tags = tags;
  return meta;
};

interface DecodeCtx {
  readonly raw: JcsObject;
  readonly label: string;
  readonly depth: number;
  readonly meta: SchemaMeta;
  readonly fail: SchemaDecodeFail;
}

type KindDecoder = (ctx: DecodeCtx) => SchemaNode;

const decodePrimitive: KindDecoder = ({ raw, label, meta, fail }) => {
  assertClosedKeys(raw, ["kind", "primitive", "meta"], label);
  const primitive = typeof raw["primitive"] === "string" ? pickOneOf(SCHEMA_PRIMITIVES, raw["primitive"]) : undefined;
  return primitive !== undefined ? { kind: "primitive", primitive, meta } : fail(`${label} schema primitive invalid`);
};

const decodeEnum: KindDecoder = ({ raw, label, meta, fail }) => {
  assertClosedKeys(raw, ["kind", "values", "meta"], label);
  const values = raw["values"];
  if (!isArrayOf(values) || values.length === 0 || !values.every(isSchemaLit))
    return fail(`${label} schema enum values must be a non-empty literal array`);
  const [head, ...tail] = values;
  return head !== undefined ? { kind: "enum", values: [head, ...tail], meta } : fail(`${label} schema enum values empty`);
};

const decodeLiteral: KindDecoder = ({ raw, label, meta, fail }) => {
  assertClosedKeys(raw, ["kind", "value", "meta"], label);
  const value = raw["value"];
  return value !== undefined && value !== null && isSchemaLit(value)
    ? { kind: "literal", value, meta }
    : fail(`${label} schema literal value invalid`);
};

const decodeArray: KindDecoder = ({ raw, label, depth, meta, fail }) => {
  assertClosedKeys(raw, ["kind", "items", "meta"], label);
  const items = raw["items"];
  return items !== undefined && items !== null
    ? { kind: "array", items: decodeSchemaNodeCore(items, label, fail, depth + 1), meta }
    : fail(`${label} schema array items missing`);
};

const assertClosedObjectKeyword = (raw: JcsObject, label: string, fail: SchemaDecodeFail): void => {
  if (raw["additional_properties"] !== false) fail(`${label} schema object additional_properties must be false`);
};

const decodeObject: KindDecoder = ({ raw, label, depth, meta, fail }) => {
  assertClosedKeys(raw, ["kind", "properties", "required", "additional_properties", "meta"], label);
  const propsRaw = raw["properties"];
  const requiredRaw = raw["required"];
  if (!isJcsObject(propsRaw)) return fail(`${label} schema object properties must be an object`);
  if (!isArrayOf(requiredRaw) || !requiredRaw.every((r): r is string => typeof r === "string"))
    return fail(`${label} schema object required must be a string array`);
  assertClosedObjectKeyword(raw, label, fail);
  const properties: Record<string, SchemaNode> = {};
  for (const [key, prop] of objectEntries(propsRaw)) {
    if (prop === undefined || prop === null) return fail(`${label} schema object property ${key} missing`);
    properties[key] = decodeSchemaNodeCore(prop, `${label}.${key}`, fail, depth + 1);
  }
  for (const key of requiredRaw) {
    if (!Object.hasOwn(properties, key)) return fail(`${label} schema object required ${key} is not a property`);
  }
  return { kind: "object", properties, required: requiredRaw, additional_properties: false, meta };
};

const decodeWrapper =
  (kind: "optional" | "nullable"): KindDecoder =>
  ({ raw, label, depth, meta, fail }) => {
    assertClosedKeys(raw, ["kind", "inner", "meta"], label);
    const inner = raw["inner"];
    return inner !== undefined && inner !== null
      ? { kind, inner: decodeSchemaNodeCore(inner, label, fail, depth + 1), meta }
      : fail(`${label} schema ${kind} inner missing`);
  };

const decodeIoReply: KindDecoder = ({ raw, label, meta, fail }) => {
  assertClosedKeys(raw, ["kind", "resource", "op", "meta"], label);
  const obj = decodeStruct(
    { resource: raw["resource"], op: raw["op"] },
    { resource: { kind: "string", non_empty: true }, op: { kind: "string", non_empty: true } },
    { label, fail },
  );
  return {
    kind: "io_reply",
    resource: assertEntityId(obj.resource, `${label} io_reply resource`),
    op: assertEntityId(obj.op, `${label} io_reply op`),
    meta,
  };
};

const decodeOpaque: KindDecoder = ({ raw, label, meta }) => {
  assertClosedKeys(raw, ["kind", "meta"], label);
  return { kind: "opaque", meta };
};

const KIND_DECODERS: Readonly<Record<SchemaNode["kind"], KindDecoder>> = {
  primitive: decodePrimitive,
  enum: decodeEnum,
  literal: decodeLiteral,
  array: decodeArray,
  object: decodeObject,
  optional: decodeWrapper("optional"),
  nullable: decodeWrapper("nullable"),
  io_reply: decodeIoReply,
  opaque: decodeOpaque,
};

export function decodeSchemaNodeCore(raw: JcsValue, label: string, fail: SchemaDecodeFail, depth = 0): SchemaNode {
  if (depth > MAX_SCHEMA_DEPTH) return fail(`${label} schema nesting exceeds ${MAX_SCHEMA_DEPTH}`);
  if (!isJcsObject(raw)) return fail(`${label} schema node must be an object`);
  const kind = raw["kind"];
  const known = typeof kind === "string" ? pickOneOf(SCHEMA_KINDS, kind) : undefined;
  const decoder = known !== undefined ? KIND_DECODERS[known] : undefined;
  if (decoder === undefined) return fail(`${label} schema kind invalid: ${String(kind)}`);
  return decoder({ raw, label, depth, meta: decodeMeta(raw["meta"], label, fail), fail });
}

export function unwrapSchema(node: SchemaNode): SchemaNode {
  return node.kind === "optional" || node.kind === "nullable" ? unwrapSchema(node.inner) : node;
}

export function unwrapOptional(node: SchemaNode): SchemaNode {
  return node.kind === "optional" ? unwrapOptional(node.inner) : node;
}

export function isNullableSchema(node: SchemaNode): boolean {
  return node.kind === "nullable" || (node.kind === "optional" && isNullableSchema(node.inner));
}

export function objectFields(node: SchemaNode | null): Readonly<Record<string, SchemaNode>> {
  if (node === null) return {};
  const u = unwrapSchema(node);
  return u.kind === "object" ? u.properties : {};
}

export function schemaAtPath(node: SchemaNode | null, path: string): SchemaNode | null {
  let cur: SchemaNode | null = node;
  for (const seg of path.split(".")) {
    if (cur === null) return null;
    cur = objectFields(cur)[seg] ?? null;
  }
  return cur;
}

const OPAQUE_CHECK: Readonly<Record<SchemaNode["kind"], (node: SchemaNode) => boolean>> = {
  opaque: () => true,
  array: (node) => node.kind === "array" && schemaContainsOpaque(node.items),
  object: (node) => node.kind === "object" && Object.values(node.properties).some(schemaContainsOpaque),
  optional: (node) => node.kind === "optional" && schemaContainsOpaque(node.inner),
  nullable: (node) => node.kind === "nullable" && schemaContainsOpaque(node.inner),
  primitive: () => false,
  enum: () => false,
  literal: () => false,
  io_reply: () => false,
};

export function schemaContainsOpaque(node: SchemaNode): boolean {
  return OPAQUE_CHECK[node.kind](node);
}

export interface SchemaLookupCore {
  readonly node: SchemaNode;
  readonly wrapped: boolean;
}

export function unwrapSchemaTracked(node: SchemaNode): SchemaLookupCore {
  let cur: SchemaNode = node;
  let wrapped = false;
  while (cur.kind === "optional" || cur.kind === "nullable") {
    wrapped = true;
    cur = cur.inner;
  }
  return { node: cur, wrapped };
}

export function secretPathsCore(node: SchemaNode, path: string): readonly string[] {
  const self = node.meta.secret === true ? [path] : [];
  const unwrapped = unwrapSchema(node);
  if (unwrapped !== node) return [...self, ...secretPathsCore(unwrapped, path)];
  if (node.kind === "object")
    return [...self, ...objectEntries(node.properties).flatMap(([key, prop]) => secretPathsCore(prop, `${path}.${key}`))];
  if (node.kind === "array") return [...self, ...secretPathsCore(node.items, `${path}[]`)];
  return self;
}

export type SchemaValueTransform = (value: JcsValue, schema: SchemaNode, unwrapped: SchemaNode, path: string) => JcsValue | undefined;

export function mapValueWithSchemaCore(value: JcsValue, schema: SchemaNode | null, transform: SchemaValueTransform, path = "$"): JcsValue {
  if (schema === null || value === null) return value;
  const unwrapped = unwrapSchema(schema);
  const transformed = transform(value, schema, unwrapped, path);
  if (transformed !== undefined) return transformed;
  if (unwrapped.kind === "array" && isArrayOf(value))
    return value.map((item, index) => mapValueWithSchemaCore(item, unwrapped.items, transform, `${path}[${index}]`));
  if (unwrapped.kind === "object" && isJcsObject(value)) {
    const fields = objectFields(schema);
    return fromEntries(
      objectEntries(value).map(([key, entry]) => [
        key,
        mapValueWithSchemaCore(entry, Object.hasOwn(fields, key) ? (fields[key] ?? null) : null, transform, `${path}.${key}`),
      ]),
    );
  }
  return value;
}

export interface UnwrappedSchemaMeta {
  readonly node: SchemaNode;
  readonly meta: SchemaMeta;
  readonly optional: boolean;
  readonly nullable: boolean;
  readonly wrapped: boolean;
}

export function unwrapSchemaMeta(node: SchemaNode): UnwrappedSchemaMeta {
  const layers: SchemaNode[] = [];
  let cur: SchemaNode = node;
  let optional = false;
  let nullable = false;
  for (;;) {
    layers.push(cur);
    if (cur.kind === "optional") optional = true;
    else if (cur.kind === "nullable") nullable = true;
    else break;
    cur = cur.inner;
  }
  const meta: { -readonly [K in keyof SchemaMeta]: SchemaMeta[K] } = {};
  for (const layer of layers) {
    for (const key of META_BOOL_KEYS) if (layer.meta[key] === true) meta[key] = true;
    if (meta.ref_cell === undefined && layer.meta.ref_cell !== undefined) meta.ref_cell = layer.meta.ref_cell;
    if (meta.doc === undefined && layer.meta.doc !== undefined) meta.doc = layer.meta.doc;
    if (meta.tags === undefined && layer.meta.tags !== undefined) meta.tags = layer.meta.tags;
  }
  return { node: cur, meta, optional, nullable, wrapped: optional || nullable };
}

export function objectSchemaPropertiesCore(stateSchema: SchemaNode | null): Readonly<Record<string, SchemaNode>> | null {
  if (stateSchema === null) return null;
  const root = unwrapSchemaMeta(stateSchema).node;
  return root.kind === "object" ? root.properties : null;
}

export interface ClassifySchemaFieldOpts {
  readonly is_key?: boolean | undefined;
  readonly ancestor_secret?: boolean | undefined;
  readonly identity_on_indexed?: boolean | undefined;
}

export function classifySchemaField(node: SchemaNode, opts: ClassifySchemaFieldOpts = {}): RegistryFieldClass {
  const { meta } = unwrapSchemaMeta(node);
  if (opts.ancestor_secret === true || meta.secret === true) return "secret";
  if (meta.noise === true) return "noise";
  if (meta.volatile === true) return "volatile";
  if (opts.is_key === true) return "key";
  if (meta.ref_cell !== undefined || (opts.identity_on_indexed === true && meta.indexed === true)) return "identity";
  return "semantic";
}

const literalColumnType = (value: string | number | boolean): RegistryColumnType => {
  if (typeof value === "boolean") return "boolean";
  return typeof value === "number" ? (Number.isSafeInteger(value) ? "int" : "number") : "string";
};

export function schemaColumnType(node: SchemaNode): RegistryColumnType {
  const unwrapped = unwrapSchema(node);
  if (unwrapped.kind === "primitive") return unwrapped.primitive;
  if (unwrapped.kind === "literal") return literalColumnType(unwrapped.value);
  if (unwrapped.kind === "enum" && unwrapped.values[0] !== undefined) return literalColumnType(unwrapped.values[0]);
  return "json";
}

export function schemaLookupAtPath(root: SchemaNode, path: string): UnwrappedSchemaMeta | null {
  let cur: SchemaNode = root;
  let optional = false;
  let nullable = false;
  for (const seg of path.replace(/^\$\./, "").split(".")) {
    const unwrapped = unwrapSchemaMeta(cur);
    optional = optional || unwrapped.optional;
    nullable = nullable || unwrapped.nullable;
    if (unwrapped.node.kind !== "object") return null;
    const next = unwrapped.node.properties[seg];
    if (next === undefined) return null;
    cur = next;
  }
  const tail = unwrapSchemaMeta(cur);
  return {
    node: tail.node,
    meta: tail.meta,
    optional: optional || tail.optional,
    nullable: nullable || tail.nullable,
    wrapped: optional || nullable || tail.wrapped,
  };
}

export const matchesMetaTagsCore = (meta: SchemaMetaMap | undefined, tags: SchemaMetaMap | undefined): boolean => {
  if (tags === undefined) return true;
  if (meta === undefined) return false;
  return Object.entries(tags).every(([key, value]) => meta[key] === value);
};

type IoResSchemaResolver = (resource_id: string, op: string) => SchemaNode | undefined;

const IO_REPLY_KEYS: readonly string[] = Object.freeze(["ok", "data", "error_code", "http_status", "io_id"]);
const PRIMITIVE_CHECKS: Readonly<Record<SchemaPrimitiveKind, (v: JcsValue) => boolean>> = {
  string: (v) => typeof v === "string" && !hasCtrlChar(v, "\t\n\r"),
  int: (v) => typeof v === "number" && Number.isSafeInteger(v) && !Object.is(v, -0),
  number: (v) => typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0),
  boolean: (v) => typeof v === "boolean",
};

type ObjectCheck = { readonly obj: JcsObject } | { readonly errs: readonly string[] };

const checkObjectValue = (value: JcsValue, path: string, expected: string): ObjectCheck => {
  if (!isJcsObject(value)) return { errs: [`${path}: expected ${expected}`] };
  if (Object.hasOwn(value, "__proto__")) return { errs: [`${path}.__proto__: forbidden key`] };
  return { obj: value };
};

type ObjectValidator<TNode> = (node: TNode, value: JcsValue, path: string, resolveIoRes?: IoResSchemaResolver) => readonly string[];

const validateObject: ObjectValidator<Extract<SchemaNode, { readonly kind: "object" }>> = (node, value, path, resolveIoRes) => {
  const check = checkObjectValue(value, path, "object");
  if ("errs" in check) return check.errs;
  const obj = check.obj;
  const errs: string[] = [];
  for (const k of node.required) if (!Object.hasOwn(obj, k)) errs.push(`${path}.${k}: missing required field`);
  for (const k of Object.keys(obj)) {
    if (!Object.hasOwn(node.properties, k)) {
      errs.push(`${path}.${k}: unexpected field`);
      continue;
    }
    const prop = node.properties[k];
    if (prop !== undefined) errs.push(...validateAt(prop, obj[k] ?? null, `${path}.${k}`, resolveIoRes));
  }
  return errs;
};

const ioReplyScalarErrs = (value: Readonly<Record<string, JcsValue>>, path: string): string[] => {
  const errs: string[] = typeof value["ok"] === "boolean" ? [] : [`${path}.ok: expected boolean`];
  if (value["error_code"] !== undefined && typeof value["error_code"] !== "string") errs.push(`${path}.error_code: expected string`);
  if (value["io_id"] !== undefined && typeof value["io_id"] !== "string") errs.push(`${path}.io_id: expected string`);
  if (value["http_status"] !== undefined && (typeof value["http_status"] !== "number" || !Number.isFinite(value["http_status"]))) {
    errs.push(`${path}.http_status: expected number`);
  }
  return errs;
};

const ioReplyOkErrs = (
  node: Extract<SchemaNode, { readonly kind: "io_reply" }>,
  value: Readonly<Record<string, JcsValue>>,
  path: string,
  resolveIoRes: IoResSchemaResolver | undefined,
): readonly string[] => {
  const errs: string[] = [];
  if (!Object.hasOwn(value, "data")) errs.push(`${path}.data: io_reply ok:true requires data`);
  if (value["error_code"] !== undefined) errs.push(`${path}.error_code: io_reply ok:true must not carry error_code`);
  const resSchema = resolveIoRes?.(node.resource, node.op);
  if (resSchema !== undefined && Object.hasOwn(value, "data")) {
    errs.push(...validateAt(resSchema, value["data"] ?? null, `${path}.data`, resolveIoRes));
  }
  return errs;
};

const ioReplyFailErrs = (value: Readonly<Record<string, JcsValue>>, path: string): readonly string[] => {
  const errs: string[] = [];
  if (value["data"] !== undefined) errs.push(`${path}.data: io_reply ok:false must not carry data`);
  if (typeof value["error_code"] !== "string" || value["error_code"].length === 0)
    errs.push(`${path}.error_code: io_reply ok:false requires non-empty error_code`);
  return errs;
};

const validateIoReply: ObjectValidator<Extract<SchemaNode, { readonly kind: "io_reply" }>> = (node, value, path, resolveIoRes) => {
  const check = checkObjectValue(value, path, "io_reply object");
  if ("errs" in check) return check.errs;
  const obj = check.obj;
  const errs = ioReplyScalarErrs(obj, path);
  for (const k of Object.keys(obj)) if (!IO_REPLY_KEYS.includes(k)) errs.push(`${path}.${k}: unexpected io_reply field`);
  if (obj["ok"] === true) errs.push(...ioReplyOkErrs(node, obj, path, resolveIoRes));
  else if (obj["ok"] === false) errs.push(...ioReplyFailErrs(obj, path));
  return errs;
};

const VALIDATORS: Readonly<
  Record<SchemaNode["kind"], (node: SchemaNode, value: JcsValue, path: string, resolveIoRes?: IoResSchemaResolver) => readonly string[]>
> = {
  primitive: (n, v, p) =>
    n.kind === "primitive" && PRIMITIVE_CHECKS[n.primitive](v)
      ? []
      : [`${p}: expected ${n.kind === "primitive" ? n.primitive : "primitive"}`],
  enum: (n, v, p) => (n.kind === "enum" && !Object.is(v, -0) && n.values.some((x) => Object.is(x, v)) ? [] : [`${p}: value not in enum`]),
  literal: (n, v, p) => (n.kind === "literal" && !Object.is(v, -0) && Object.is(n.value, v) ? [] : [`${p}: expected literal`]),
  optional: (n, v, p, r) => (n.kind !== "optional" || v === undefined ? [] : validateAt(n.inner, v, p, r)),
  nullable: (n, v, p, r) => (n.kind !== "nullable" || v === null ? [] : validateAt(n.inner, v, p, r)),
  array: (n, v, p, r) =>
    n.kind === "array" && isArrayOf(v) ? v.flatMap((item, i) => validateAt(n.items, item, `${p}[${i}]`, r)) : [`${p}: expected array`],
  object: (n, v, p, r) => (n.kind === "object" ? validateObject(n, v, p, r) : []),
  io_reply: (n, v, p, r) => (n.kind === "io_reply" ? validateIoReply(n, v, p, r) : []),
  opaque: (n, v, p) =>
    n.kind === "opaque" && isJcsObject(v) && !Object.hasOwn(v, "__proto__") && isValidJcsValueCore(v)
      ? []
      : [`${p}: expected opaque JCS object`],
};

const validateAt = (node: SchemaNode, value: JcsValue, path: string, resolveIoRes?: IoResSchemaResolver): readonly string[] =>
  VALIDATORS[node.kind](node, value, path, resolveIoRes);

export const validateSchemaNode = (node: SchemaNode, value: JcsValue, resolveIoRes?: IoResSchemaResolver): readonly string[] =>
  validateAt(node, value, "$", resolveIoRes);
