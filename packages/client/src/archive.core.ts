import type { JcsValue } from "@capcli/protocol";

export function mapBlobRefs(value: JcsValue, resolve: (blobPath: string) => JcsValue): JcsValue {
  if (typeof value === "string" && value.startsWith("@blob:")) return resolve(value.slice(6));
  if (Array.isArray(value)) return value.map((item) => mapBlobRefs(item, resolve));
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapBlobRefs(v, resolve)]));
  return value;
}
