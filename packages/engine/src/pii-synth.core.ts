import {
  type HmacFn,
  type JcsValue,
  type SchemaNode,
  canonicalizeJcs,
  fromEntries,
  isArrayOf,
  isJcsObject,
  objectEntries,
} from "@capcli/protocol";

const synthPiiScalar = (value: JcsValue, hashHex: string): JcsValue => {
  if (typeof value === "string") return `pii_${hashHex.slice(0, 12)}`;
  if (typeof value === "number") return Number.parseInt(hashHex.slice(0, 8), 16) % 1_000_000;
  if (typeof value === "boolean") return (Number.parseInt(hashHex.slice(0, 2), 16) & 1) === 1;
  return value;
};

const synthAt = (value: JcsValue, schema: SchemaNode | null, seed: string, path: string, hmac: HmacFn): JcsValue => {
  if (schema === null || value === null) return value;
  if (schema.meta.pii) return synthPiiScalar(value, hmac(seed, `${path}\0${canonicalizeJcs(value)}`));
  if (schema.kind === "optional" || schema.kind === "nullable") return synthAt(value, schema.inner, seed, path, hmac);
  if (schema.kind === "array" && isArrayOf(value)) return value.map((item, i) => synthAt(item, schema.items, seed, `${path}[${i}]`, hmac));
  if (schema.kind === "object" && isJcsObject(value)) {
    return fromEntries(
      objectEntries(value).map(([k, v]) => [
        k,
        synthAt(v, Object.hasOwn(schema.properties, k) ? (schema.properties[k] ?? null) : null, seed, `${path}.${k}`, hmac),
      ]),
    );
  }
  return value;
};

export const synthesizePii = (value: JcsValue, schema: SchemaNode, seed: string, hmac: HmacFn): JcsValue =>
  synthAt(value, schema, seed, "$", hmac);
