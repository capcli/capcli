import { fromEntries, isArrayOf, isJcsObject, objectEntries } from "./object.core.js";
import type { SchemaMeta, SchemaMetaMap, SchemaNode } from "./schema.types.js";
import type { RegistryColumnType, RegistryFieldClass } from "./system.types.js";
import type { JcsValue } from "./wire.types.js";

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

const META_BOOL_KEYS: readonly ("pii" | "secret" | "volatile" | "noise" | "indexed")[] = ["pii", "secret", "volatile", "noise", "indexed"];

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
