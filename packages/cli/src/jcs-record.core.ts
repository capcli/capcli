import type { JcsObject, JcsValue } from "@capcli/protocol";

export function narrowJcsRecordCore(value: JcsValue): JcsObject {
  const out: Record<string, JcsValue> = {};
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    for (const entry of Object.entries(value)) {
      out[entry[0]] = entry[1];
    }
  }
  return out;
}
