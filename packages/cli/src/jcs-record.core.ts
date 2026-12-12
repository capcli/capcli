import { type JcsObject, type JcsValue, createCapcliError } from "@capcli/protocol";
import type { JsonObject, JsonValue } from "@dyffr/contracts";

export function narrowJcsRecordCore(value: JcsValue): JcsObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
  }
  const out: Record<string, JcsValue> = {};
  for (const entry of Object.entries(value)) out[entry[0]] = entry[1];
  return out;
}

function toJcs(val: JsonValue): JcsValue {
  if (val === null || typeof val === "string" || typeof val === "number" || typeof val === "boolean") return val;
  if (Array.isArray(val)) return val.map(toJcs);
  const out: Record<string, JcsValue> = {};
  for (const [k, v] of Object.entries(val)) out[k] = toJcs(v);
  return out;
}

export function buildQueryParamsCore(rawParams: JsonValue | undefined): JsonObject {
  const out: Record<string, JsonValue> = {};
  if (rawParams === undefined || rawParams === null || typeof rawParams !== "object" || Array.isArray(rawParams)) return out;
  for (const [k, v] of Object.entries(rawParams)) out[k] = v;
  return out;
}

export function buildTransportRpcPayloadCore(args: Readonly<Record<string, JsonValue>>): Readonly<Record<string, JcsValue>> {
  const out: Record<string, JcsValue> = {};
  for (const [k, v] of Object.entries(args)) out[k] = toJcs(v);
  return out;
}
