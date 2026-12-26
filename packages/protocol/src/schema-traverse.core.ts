import type { SchemaNode } from "./schema.types.js";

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

/** True when any node in the tree is `s.opaque()` (SQL projection / view_fence ban check). */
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
