import { type JcsValue, assertSafeRelativePath, cmpLex, createCapcliError } from "@capcli/protocol";

export const BUNDLE_ENTRY_RE: RegExp = /^[A-Za-z0-9_-]+\.(?:js|sql)$/;
export const BUNDLE_FILE_RE: RegExp =
  /^(?:registry\.json|contracts\.d\.ts|bundle\.sig\.json|vault_refs\.json|cells\/[A-Za-z0-9_-]+\.js|views\/[A-Za-z0-9_-]+\.sql)$/;

export function validateBundleExportFilesCore(bundleFiles: Readonly<Record<string, Uint8Array>>): readonly string[] {
  const keys = Object.keys(bundleFiles).sort(cmpLex);
  for (const key of keys) {
    if (assertSafeRelativePath(key) !== key || !BUNDLE_FILE_RE.test(key))
      throw createCapcliError("E_CONTRACT_VIOLATION", `disallowed bundle file ${key}`, "caller");
    const bytes = bundleFiles[key];
    if (!(bytes instanceof Uint8Array)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid bundle bytes for ${key}`, "caller");
  }
  if (!Object.hasOwn(bundleFiles, "registry.json") || !Object.hasOwn(bundleFiles, "contracts.d.ts")) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "bundle missing registry.json or contracts.d.ts", "caller");
  }
  return keys;
}

export function mapBlobRefsCore(value: JcsValue, resolve: (blobPath: string) => JcsValue): JcsValue {
  if (typeof value === "string" && value.startsWith("@blob:")) return resolve(value.slice(6));
  if (Array.isArray(value)) return value.map((item) => mapBlobRefsCore(item, resolve));
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapBlobRefsCore(v, resolve)]));
  return value;
}

export function assertResolvedPayloadCore(value: JcsValue): JcsValue {
  return mapBlobRefsCore(value, () => {
    throw createCapcliError("E_CONTRACT_VIOLATION", "unresolved @blob: reference in remote payload", "caller");
  });
}
