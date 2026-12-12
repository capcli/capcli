import { type JcsValue, UnimplementedError } from "@capcli/protocol";

export function canonicalizeJcsCore(_value: JcsValue): string {
  throw new UnimplementedError("jcs.canonicalize");
}

export function parseJcsCore(_raw: string): JcsValue {
  throw new UnimplementedError("jcs.parse");
}

export function assertStrictJcsCore(_value: unknown): JcsValue {
  throw new UnimplementedError("jcs.assertStrict");
}

export function canonicalizeEnvelopeCore(value: object): string {
  return canonicalizeJcsCore(assertStrictJcsCore(value));
}

export function toJcsValueCore(value: unknown): JcsValue {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.map(toJcsValueCore);
  if (typeof value !== "object") return null;
  const out: Record<string, JcsValue> = {};
  for (const [k, v] of Object.entries(value)) out[k] = toJcsValueCore(v);
  return out;
}
