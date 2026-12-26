import { assertClosedKeys } from "./decode.core.js";
import { assertEntityId } from "./ids.core.js";
import { isArrayOf, isJcsObject, objectEntries, pickOneOf } from "./object.core.js";
import type { SchemaLiteral, SchemaMeta, SchemaMetaMap, SchemaNode, SchemaPrimitiveKind } from "./schema.types.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

/**
 * Strict closed-key decode of a serialized SchemaNode (external view
 * descriptors, registry JSON). Single owner for the wire shape; callers
 * supply the failure constructor so diagnostics stay domain-typed.
 */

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

const decodeTags = (raw: JcsValue | undefined, label: string, fail: SchemaDecodeFail): SchemaMetaMap | undefined => {
  if (raw === undefined) return undefined;
  if (!isJcsObject(raw)) return fail(`${label} meta.tags must be an object`);
  const tags: Record<string, string | number | boolean> = {};
  for (const [key, value] of objectEntries(raw)) {
    if (!isSchemaLit(value)) return fail(`${label} meta.tags.${key} must be string, number, or boolean`);
    tags[key] = value;
  }
  return tags;
};

const decodeMeta = (raw: JcsValue | undefined, label: string, fail: SchemaDecodeFail): SchemaMeta => {
  if (raw === undefined) return {};
  if (!isJcsObject(raw)) return fail(`${label} meta must be an object`);
  assertClosedKeys(raw, ["pii", "secret", "volatile", "noise", "indexed", "refCell", "doc", "tags"], `${label} meta`);
  const meta: {
    pii?: boolean;
    secret?: boolean;
    volatile?: boolean;
    noise?: boolean;
    indexed?: boolean;
    refCell?: string;
    doc?: string;
    tags?: SchemaMetaMap;
  } = {};
  for (const key of META_BOOL_KEYS) {
    const value = raw[key];
    if (value !== undefined) {
      if (typeof value !== "boolean") return fail(`${label} meta.${key} must be boolean`);
      meta[key] = value;
    }
  }
  for (const key of ["refCell", "doc"] as const) {
    const value = raw[key];
    if (value !== undefined) {
      if (typeof value !== "string") return fail(`${label} meta.${key} must be a string`);
      meta[key] = value;
    }
  }
  const tags = decodeTags(raw["tags"], label, fail);
  if (tags !== undefined) meta.tags = tags;
  return meta;
};

const reqString = (rec: JcsObject, key: string, label: string, fail: SchemaDecodeFail): string => {
  const value = rec[key];
  return typeof value === "string" && value.length > 0 ? value : fail(`${label} ${key} must be a non-empty string`);
};

interface SchemaDecodeOptions {
  /** Authored descriptors (external views) reject additionalProperties:true;
   * stored registry schemas normalize it to closed (legacy reader). */
  readonly strictClosedObjects?: boolean | undefined;
}

interface DecodeCtx {
  readonly raw: JcsObject;
  readonly label: string;
  readonly depth: number;
  readonly meta: SchemaMeta;
  readonly fail: SchemaDecodeFail;
  readonly options: SchemaDecodeOptions;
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

const decodeArray: KindDecoder = ({ raw, label, depth, meta, fail, options }) => {
  assertClosedKeys(raw, ["kind", "items", "meta"], label);
  const items = raw["items"];
  return items !== undefined && items !== null
    ? { kind: "array", items: decodeSchemaNodeCore(items, label, fail, depth + 1, options), meta }
    : fail(`${label} schema array items missing`);
};

const decodeObject: KindDecoder = ({ raw, label, depth, meta, fail, options }) => {
  assertClosedKeys(raw, ["kind", "properties", "required", "additionalProperties", "meta"], label);
  const propsRaw = raw["properties"];
  const requiredRaw = raw["required"];
  if (!isJcsObject(propsRaw)) return fail(`${label} schema object properties must be an object`);
  if (!isArrayOf(requiredRaw) || !requiredRaw.every((r): r is string => typeof r === "string"))
    return fail(`${label} schema object required must be a string array`);
  if (options.strictClosedObjects === true && raw["additionalProperties"] !== false)
    return fail(`${label} schema object additionalProperties must be false`);
  // Closed-object law: SchemaNode objects are always closed; the registry
  // reader normalizes additionalProperties to false (legacy/hand-authored
  // registry schemas may carry true/omitted).
  const properties: Record<string, SchemaNode> = {};
  for (const [key, prop] of objectEntries(propsRaw)) {
    if (prop === undefined || prop === null) return fail(`${label} schema object property ${key} missing`);
    properties[key] = decodeSchemaNodeCore(prop, `${label}.${key}`, fail, depth + 1, options);
  }
  for (const key of requiredRaw) {
    if (!Object.hasOwn(properties, key)) return fail(`${label} schema object required ${key} is not a property`);
  }
  return { kind: "object", properties, required: requiredRaw, additionalProperties: false, meta };
};

const decodeWrapper =
  (kind: "optional" | "nullable"): KindDecoder =>
  ({ raw, label, depth, meta, fail, options }) => {
    assertClosedKeys(raw, ["kind", "inner", "meta"], label);
    const inner = raw["inner"];
    return inner !== undefined && inner !== null
      ? { kind, inner: decodeSchemaNodeCore(inner, label, fail, depth + 1, options), meta }
      : fail(`${label} schema ${kind} inner missing`);
  };

const decodeIoReply: KindDecoder = ({ raw, label, meta, fail }) => {
  assertClosedKeys(raw, ["kind", "resource", "op", "meta"], label);
  return {
    kind: "io_reply",
    resource: assertEntityId(reqString(raw, "resource", label, fail), `${label} io_reply resource`),
    op: assertEntityId(reqString(raw, "op", label, fail), `${label} io_reply op`),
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

export function decodeSchemaNodeCore(
  raw: JcsValue,
  label: string,
  fail: SchemaDecodeFail,
  depth = 0,
  options: SchemaDecodeOptions = {},
): SchemaNode {
  if (depth > MAX_SCHEMA_DEPTH) return fail(`${label} schema nesting exceeds ${MAX_SCHEMA_DEPTH}`);
  if (!isJcsObject(raw)) return fail(`${label} schema node must be an object`);
  const kind = raw["kind"];
  const known = typeof kind === "string" ? pickOneOf(SCHEMA_KINDS, kind) : undefined;
  const decoder = known !== undefined ? KIND_DECODERS[known] : undefined;
  if (decoder === undefined) return fail(`${label} schema kind invalid: ${String(kind)}`);
  return decoder({ raw, label, depth, meta: decodeMeta(raw["meta"], label, fail), fail, options });
}
