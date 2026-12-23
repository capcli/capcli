import { DiagCode, assertSafeRelativePath, cmpLex, createCapcliError } from "@capcli/protocol";

export const BUNDLE_ENTRY_RE: RegExp = /^[A-Za-z0-9_-]+\.(?:js|sql)$/;
const BUNDLE_FILE_RE: RegExp =
  /^(?:registry\.json|contracts\.d\.ts|bundle\.sig\.json|vault_refs\.json|cells\/[A-Za-z0-9_-]+\.js|views\/[A-Za-z0-9_-]+\.sql)$/;

export function validateBundleExportFilesCore(bundleFiles: Readonly<Record<string, Uint8Array>>): readonly string[] {
  const keys = Object.keys(bundleFiles).sort(cmpLex);
  for (const key of keys) {
    if (assertSafeRelativePath(key) !== key || !BUNDLE_FILE_RE.test(key))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `disallowed bundle file ${key}`, culprit: "caller" });
    const bytes = bundleFiles[key];
    if (!(bytes instanceof Uint8Array))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid bundle bytes for ${key}`, culprit: "caller" });
  }
  if (!Object.hasOwn(bundleFiles, "registry.json") || !Object.hasOwn(bundleFiles, "contracts.d.ts")) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "bundle missing registry.json or contracts.d.ts",
      culprit: "caller",
    });
  }
  return keys;
}
