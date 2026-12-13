import type { JcsObject } from "@capcli/contracts";
import { type JcsValue, UnimplementedError, createCapcliError } from "@capcli/contracts";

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
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      throw createCapcliError("E_CONTRACT_VIOLATION", "invalid JCS number");
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => toJcsValueCore(item));
  if (typeof value !== "object") {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported JCS type ${typeof value}`);
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJcsValueCore(v)]));
}

export function isJcsObjectValueCore(value: JcsValue | undefined | null): value is JcsObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
