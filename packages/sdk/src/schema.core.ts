import {
  type Int,
  type JcsObject,
  type SchemaDef,
  type SchemaMeta,
  type SchemaMetaMap,
  type SchemaNode,
  type SchemaPrimitiveKind,
  contractFail,
  fromEntries,
  hasOwn,
  isArrayOf,
  isPlainRecord,
  objectEntries,
} from "@capcli/protocol";
import type { SchemaNodeCarrier } from "./builder.phase.types.js";
import type { SchemaCompositeArg, SchemaDsl } from "./builder.types.js";
import { assertNonEmptyCore, assertSafeEntityIdCore } from "./fail.core.js";

const PRIMITIVES: readonly SchemaPrimitiveKind[] = ["string", "int", "number", "boolean"];
const EMPTY_META: SchemaMeta = Object.freeze({});
export const once = <T>(curr: T | undefined, label: string, next: T): T =>
  curr === undefined ? next : contractFail(`${label} already configured`);

const isValidLit = (v: string | number | boolean): boolean =>
  typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0));
export const isSchemaNode = (v: unknown): v is SchemaNode =>
  isPlainRecord(v) && typeof v["kind"] === "string" && hasOwn(v, "meta") && isPlainRecord(v["meta"]);
const isReplyArg = (arg: unknown): arg is { readonly resource: string; readonly op: string } =>
  isPlainRecord(arg) && typeof arg["resource"] === "string" && typeof arg["op"] === "string";
export const isSchemaNodeCarrier = (arg: unknown): arg is SchemaNodeCarrier =>
  isPlainRecord(arg) && !isReplyArg(arg) && isSchemaNode(arg["node"]);
const isShapeRecord = (arg: SchemaCompositeArg): arg is Readonly<Record<string, SchemaNodeCarrier>> =>
  isPlainRecord(arg) && !isReplyArg(arg) && !isSchemaNodeCarrier(arg);
const normalizeMetaEntry = (key: unknown, value: unknown, label: string): readonly [string, string | number | boolean] => {
  if (typeof key !== "string") return contractFail(`${label} meta key must be a string`);
  assertNonEmptyCore(key, `${label} meta key`);
  if (key === "__proto__") return contractFail(`${label} meta key __proto__ is forbidden`);
  if (
    typeof value !== "string" &&
    typeof value !== "boolean" &&
    !(typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0))
  )
    return contractFail(`${label} meta value for ${key} must be a string, finite number, or boolean`);
  return [key, value];
};

export const mergeMeta = (current: SchemaMetaMap | undefined, key: unknown, value: unknown, label: string): SchemaMetaMap => {
  const [k, v] = normalizeMetaEntry(key, value, label);
  return Object.freeze({ ...current, [k]: v });
};

const isOptionalNode = (node: SchemaNode): boolean => node.kind === "optional" || (node.kind === "nullable" && isOptionalNode(node.inner));
const requireCarrier = (arg: SchemaCompositeArg, label: string): SchemaNodeCarrier =>
  isSchemaNodeCarrier(arg) ? arg : contractFail(`${label} requires SchemaDef`);
const wrapInner = (kind: "optional" | "nullable", arg: SchemaCompositeArg): SchemaNode => {
  const inner = requireCarrier(arg, kind).node;
  return inner.kind === kind ? inner : { kind, inner, meta: EMPTY_META };
};

const COMPOSITES: Readonly<Record<string, (arg: SchemaCompositeArg) => SchemaNode>> = {
  enum: (arg): SchemaNode => {
    if (!isArrayOf(arg) || arg.length === 0 || !arg.every(isValidLit) || new Set(arg).size !== arg.length) {
      return contractFail("enum requires non-empty unique primitives");
    }
    const [first, ...rest] = arg;
    return { kind: "enum", values: Object.freeze([first, ...rest]), meta: EMPTY_META };
  },
  literal: (arg) =>
    (typeof arg === "string" || typeof arg === "number" || typeof arg === "boolean") && isValidLit(arg)
      ? { kind: "literal", value: arg, meta: EMPTY_META }
      : contractFail("invalid literal value"),
  array: (arg) => ({ kind: "array", items: requireCarrier(arg, "array").node, meta: EMPTY_META }),
  object: (arg) => {
    if (!isShapeRecord(arg)) return contractFail("object requires schema shape record");
    const entries = objectEntries(arg).map(([k, v]): readonly [string, SchemaNode] => {
      assertNonEmptyCore(k, "object property");
      return isSchemaNodeCarrier(v) ? [k, v.node] : contractFail(`invalid schema for property ${k}`);
    });
    const required = Object.freeze(entries.filter(([, n]) => !isOptionalNode(n)).map(([k]) => k));
    return {
      kind: "object",
      properties: Object.freeze(fromEntries(entries)),
      required,
      additional_properties: false,
      meta: EMPTY_META,
    };
  },
  ref: (arg) =>
    typeof arg === "string"
      ? { kind: "primitive", primitive: "string", meta: Object.freeze({ ref_cell: assertSafeEntityIdCore(arg, "ref cellId") }) }
      : contractFail("ref requires cellId string"),
  io_reply: (arg) =>
    isReplyArg(arg)
      ? {
          kind: "io_reply",
          resource: assertSafeEntityIdCore(arg.resource, "io_reply resource"),
          op: assertSafeEntityIdCore(arg.op, "io_reply op"),
          meta: EMPTY_META,
        }
      : contractFail("io_reply requires { resource, op }"),
  optional: (arg) => wrapInner("optional", arg),
  nullable: (arg) => wrapInner("nullable", arg),
};

function wrap<TOutput>(node: SchemaNode): SchemaDef<TOutput> {
  const frozen = Object.freeze(node);
  const patch = (meta: SchemaMeta): SchemaDef<TOutput> => wrap({ ...frozen, meta: Object.freeze({ ...frozen.meta, ...meta }) });
  return Object.freeze({
    node: frozen,
    optional: () => wrap<TOutput | undefined>(frozen.kind === "optional" ? frozen : { kind: "optional", inner: frozen, meta: EMPTY_META }),
    nullable: () => wrap<TOutput | null>(frozen.kind === "nullable" ? frozen : { kind: "nullable", inner: frozen, meta: EMPTY_META }),
    index: () => patch({ indexed: true }),
    pii: () => patch({ pii: true }),
    secret: () => patch({ secret: true }),
    volatile: () => patch({ volatile: true }),
    noise: () => patch({ noise: true }),
    doc: (text: string) => patch({ doc: assertNonEmptyCore(text, "schema doc") }),
    meta: (key: string, value: string | number | boolean) => patch({ tags: mergeMeta(frozen.meta.tags, key, value, "schema") }),
  });
}

const createSchemaNodeCore = <TOutput>(primitive: SchemaPrimitiveKind): SchemaDef<TOutput> =>
  PRIMITIVES.includes(primitive)
    ? wrap<TOutput>({ kind: "primitive", primitive, meta: EMPTY_META })
    : contractFail(`invalid primitive ${primitive}`);
const isIntValue = (value: number): value is Int => Number.isSafeInteger(value) && !Object.is(value, -0);
export const int = (value: number): Int => (isIntValue(value) ? value : contractFail(`int() requires a safe integer, got ${value}`));

function createSchemaCompositeCore<TOutput>(kind: string, arg: SchemaCompositeArg): SchemaDef<TOutput> {
  if (!hasOwn(COMPOSITES, kind)) return contractFail(`unknown schema kind ${kind}`);
  const build = COMPOSITES[kind];
  return build !== undefined ? wrap<TOutput>(build(arg)) : contractFail(`unknown schema kind ${kind}`);
}

export const s: SchemaDsl = {
  string: () => createSchemaNodeCore("string"),
  int: () => createSchemaNodeCore("int"),
  number: () => createSchemaNodeCore("number"),
  boolean: () => createSchemaNodeCore("boolean"),
  enum: (values) => createSchemaCompositeCore("enum", values),
  literal: (value) => createSchemaCompositeCore("literal", value),
  array: (items) => createSchemaCompositeCore("array", items),
  object: (shape) => createSchemaCompositeCore("object", shape),
  ref: (cellId) => createSchemaCompositeCore("ref", cellId),
  io_reply: (resourceId, op) => createSchemaCompositeCore("io_reply", { resource: resourceId, op }),
  opaque: (): SchemaDef<JcsObject> => wrap<JcsObject>({ kind: "opaque", meta: EMPTY_META }),
  optional: (inner) => createSchemaCompositeCore("optional", inner),
  nullable: (inner) => createSchemaCompositeCore("nullable", inner),
};
