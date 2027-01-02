import {
  type Int,
  type JcsObject,
  type PrefetchParamBinding,
  type SchemaDef,
  type SchemaMeta,
  type SchemaMetaMap,
  type SchemaNode,
  type SchemaPrimitiveKind,
  assertClosedKeys,
  assertFieldPath,
  contractFail,
  fromEntries,
  hasOwn,
  isArrayOf,
  isPlainRecord,
  objectEntries,
  reqEnum,
  reqNonEmptyStr,
  reqObjValue,
} from "@capcli/protocol";
import { assertNonEmptyCore, assertSafeEntityIdCore } from "./builder.core.js";
import type { PrefetchBind, PrefetchScalar, SchemaCompositeArg, SchemaDsl, SchemaNodeCarrier } from "./builder.types.js";

const PRIMITIVES: readonly SchemaPrimitiveKind[] = ["string", "int", "number", "boolean"];
const EMPTY_META: SchemaMeta = Object.freeze({});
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

const isPrefetchScalar = (value: unknown): value is PrefetchScalar =>
  value === null ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0));

const pathBinding = <TSource extends "payload" | "state">(
  source: TSource,
  path: string,
  fallback: PrefetchScalar | undefined,
): { readonly source: TSource; readonly path: string; readonly fallback?: PrefetchScalar | undefined } =>
  Object.freeze({
    source,
    path: assertFieldPath(assertNonEmptyCore(path, `bind.${source} path`), `bind.${source} path`),
    ...(fallback !== undefined
      ? { fallback: isPrefetchScalar(fallback) ? fallback : contractFail(`bind.${source} fallback must be a scalar`) }
      : {}),
  });

export const bind: PrefetchBind = Object.freeze({
  payload: (path: string, fallback?: PrefetchScalar) => pathBinding("payload", path, fallback),
  state: (path: string, fallback?: PrefetchScalar) => pathBinding("state", path, fallback),
  const: (value: PrefetchScalar) =>
    Object.freeze({ source: "const" as const, value: isPrefetchScalar(value) ? value : contractFail("bind.const value must be a scalar") }),
});

const DESCRIPTOR_KEYS: Readonly<Record<"payload" | "state" | "const", readonly string[]>> = {
  payload: ["source", "path", "fallback"],
  state: ["source", "path", "fallback"],
  const: ["source", "value"],
};

const normalizeBinding = (label: string, key: string, value: unknown): PrefetchParamBinding => {
  if (!isPlainRecord(value)) return contractFail(`prefetch param ${label}.${key} must be a bind.payload/bind.state/bind.const descriptor`);
  const descriptor = reqObjValue(value, `prefetch param ${label}.${key}`);
  const source = reqEnum(descriptor, "source", ["payload", "state", "const"] as const, {
    fail: () => contractFail(`prefetch param ${label}.${key} must be a bind.payload/bind.state/bind.const descriptor`),
  });
  assertClosedKeys(descriptor, DESCRIPTOR_KEYS[source], `prefetch param ${label}.${key} descriptor`);
  if (source === "const") {
    const constant = descriptor["value"];
    return isPrefetchScalar(constant)
      ? Object.freeze({ source, value: constant })
      : contractFail(`prefetch param ${label}.${key} const value must be a scalar`);
  }
  return normalizePathBinding(label, key, source, descriptor);
};

const normalizePathBinding = (label: string, key: string, source: "payload" | "state", value: JcsObject): PrefetchParamBinding => {
  const path = reqNonEmptyStr(value, "path", {
    fail: () => contractFail(`prefetch param ${label}.${key} ${source} path must be a non-empty string`),
  });
  const fallback = value["fallback"];
  if (fallback !== undefined && !isPrefetchScalar(fallback))
    return contractFail(`prefetch param ${label}.${key} fallback must be a scalar`);
  return pathBinding(source, path, fallback);
};

export const normalizePrefetchParams = (params: unknown, label: string): Readonly<Record<string, PrefetchParamBinding>> => {
  if (!isPlainRecord(params)) return contractFail(`prefetch params ${label} must be a record of bind descriptors`);
  return Object.freeze(
    fromEntries(
      objectEntries(params).map(([key, value]): readonly [string, PrefetchParamBinding] => [
        assertNonEmptyCore(key, `${label} prefetch param`),
        normalizeBinding(label, key, value),
      ]),
    ),
  );
};
