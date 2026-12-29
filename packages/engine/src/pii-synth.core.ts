import { type HmacFn, type JcsValue, type SchemaNode, canonicalizeJcs, mapValueWithSchemaCore } from "@capcli/protocol";

const synthPiiScalar = (value: JcsValue, hashHex: string): JcsValue => {
  if (typeof value === "string") return `pii_${hashHex.slice(0, 12)}`;
  if (typeof value === "number") return Number.parseInt(hashHex.slice(0, 8), 16) % 1_000_000;
  if (typeof value === "boolean") return (Number.parseInt(hashHex.slice(0, 2), 16) & 1) === 1;
  return value;
};

export const synthesizePii = (value: JcsValue, schema: SchemaNode, seed: string, hmac: HmacFn): JcsValue =>
  mapValueWithSchemaCore(value, schema, (nodeValue, node, unwrapped, path) =>
    node.meta.pii || unwrapped.meta.pii ? synthPiiScalar(nodeValue, hmac(seed, `${path}\0${canonicalizeJcs(nodeValue)}`)) : undefined,
  );
