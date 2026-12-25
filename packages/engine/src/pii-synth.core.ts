import {
  type HmacFn,
  type JcsValue,
  type SchemaNode,
  canonicalizeJcs,
  fromEntries,
  isArrayOf,
  isJcsObject,
  objectEntries,
  objectFields,
  unwrapSchema,
} from "@capcli/protocol";

const synthPiiScalar = (value: JcsValue, hashHex: string): JcsValue => {
  if (typeof value === "string") return `pii_${hashHex.slice(0, 12)}`;
  if (typeof value === "number") return Number.parseInt(hashHex.slice(0, 8), 16) % 1_000_000;
  if (typeof value === "boolean") return (Number.parseInt(hashHex.slice(0, 2), 16) & 1) === 1;
  return value;
};

const synthAt = (value: JcsValue, schema: SchemaNode | null, seed: string, path: string, hmac: HmacFn): JcsValue => {
  if (schema === null || value === null) return value;
  const unwrapped = unwrapSchema(schema);
  if (schema.meta.pii || unwrapped.meta.pii) return synthPiiScalar(value, hmac(seed, `${path}\0${canonicalizeJcs(value)}`));
  if (unwrapped.kind === "array" && isArrayOf(value))
    return value.map((item, i) => synthAt(item, unwrapped.items, seed, `${path}[${i}]`, hmac));
  if (unwrapped.kind === "object" && isJcsObject(value)) {
    const fields = objectFields(schema);
    return fromEntries(
      objectEntries(value).map(([k, v]) => [
        k,
        synthAt(v, Object.hasOwn(fields, k) ? (fields[k] ?? null) : null, seed, `${path}.${k}`, hmac),
      ]),
    );
  }
  return value;
};

export const synthesizePii = (value: JcsValue, schema: SchemaNode, seed: string, hmac: HmacFn): JcsValue =>
  synthAt(value, schema, seed, "$", hmac);
