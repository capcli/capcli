import {
  type HmacFn,
  type JcsValue,
  type SchemaNode,
  type SecretLeakConfidence,
  canonicalizeJcs,
  isArrayOf,
  isJcsObject,
  mapValueWithSchemaCore,
  objectEntries,
  objectFields,
  objectValues,
  unwrapSchemaMeta,
} from "@capcli/protocol";

export function secretLeakConfidenceOfReasonCore(reason: string): SecretLeakConfidence | null {
  if (reason.includes("confidence=high")) return "high";
  if (reason.includes("confidence=low")) return "low";
  return null;
}

export function redactSecrets(value: JcsValue, schema: SchemaNode): JcsValue {
  return mapValueWithSchemaCore(value, schema, (_value, node) => (unwrapSchemaMeta(node).meta.secret === true ? "[REDACTED]" : undefined));
}

const collectStringLeaves = (value: JcsValue): readonly string[] => {
  if (typeof value === "string") return value.length > 0 ? [value] : [];
  if (isArrayOf(value)) return value.flatMap(collectStringLeaves);
  if (isJcsObject(value)) return objectValues(value).flatMap(collectStringLeaves);
  return [];
};

const secretLeavesOf = (value: JcsValue, schema: SchemaNode | null): readonly string[] => {
  if (schema === null || value === null) return [];
  const unwrapped = unwrapSchemaMeta(schema);
  if (unwrapped.meta.secret === true) return collectStringLeaves(value);
  const node = unwrapped.node;
  if (node.kind === "array" && isArrayOf(value)) return value.flatMap((item) => secretLeavesOf(item, node.items));
  if (node.kind === "object" && isJcsObject(value)) {
    const fields = objectFields(schema);
    return objectEntries(value).flatMap(([key, entry]) => secretLeavesOf(entry, Object.hasOwn(fields, key) ? (fields[key] ?? null) : null));
  }
  return [];
};

export function collectSecretLeafStrings(value: JcsValue, schema: SchemaNode | null): readonly string[] {
  return schema === null ? [] : [...new Set(secretLeavesOf(value, schema))];
}

const MIN_SUBSTRING_SECRET_LEN = 4;

export function scrubSecretLeafStrings(text: string, secretLeaves: readonly string[]): string {
  let out = text;
  const ordered = [...new Set(secretLeaves)].filter((leaf) => leaf.length > 0).sort((a, b) => b.length - a.length);
  for (const leaf of ordered) {
    if (leaf.length >= MIN_SUBSTRING_SECRET_LEN) out = out.replaceAll(leaf, "[REDACTED]");
    else if (out === leaf) out = "[REDACTED]";
  }
  return out;
}

const synthPiiScalar = (value: JcsValue, hashHex: string): JcsValue => {
  if (typeof value === "string") return `pii_${hashHex.slice(0, 12)}`;
  if (typeof value === "number") return Number.parseInt(hashHex.slice(0, 8), 16) % 1_000_000;
  if (typeof value === "boolean") return (Number.parseInt(hashHex.slice(0, 2), 16) & 1) === 1;
  return value;
};

export const synthesizePii = (value: JcsValue, schema: SchemaNode, seed: string, hmac: HmacFn): JcsValue =>
  mapValueWithSchemaCore(value, schema, (nodeValue, node, _unwrapped, path) =>
    unwrapSchemaMeta(node).meta.pii === true ? synthPiiScalar(nodeValue, hmac(seed, `${path}\0${canonicalizeJcs(nodeValue)}`)) : undefined,
  );
