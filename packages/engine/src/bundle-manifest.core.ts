import { canonicalizeJcs, cmpLex, objectEntries } from "@capcli/protocol";
import { BUNDLE_SIG_FILENAME, sigContractFailCore, sigFailCore } from "./bundle-manifest-parse.core.js";
import type { BundleFilesInput, BundleManifestFile, BundleManifestV2 } from "./bundle-manifest.types.js";
import { isPortableRelativePathCore, pathFoldKeyCore } from "./portable-path.core.js";

const REQUIRED_SIGNED_FILES: readonly string[] = ["registry.json", "contracts.d.ts", "vault_refs.json"];

export function buildBundleManifestCore(
  bundleSha256: string,
  registryBytes: Uint8Array,
  contractsBytes: Uint8Array,
  files: Readonly<Record<string, Uint8Array>>,
  sha256Bytes: (bytes: Uint8Array) => string,
): BundleManifestV2 {
  const entries = objectEntries(files)
    .filter(([path]) => path !== BUNDLE_SIG_FILENAME)
    .map(([path, bytes]): BundleManifestFile => ({ path, sha256: sha256Bytes(bytes), size: bytes.byteLength }))
    .sort((a, b) => cmpLex(a.path, b.path));
  const folded = new Set<string>();
  for (const entry of entries) {
    if (!isPortableRelativePathCore(entry.path) || folded.has(pathFoldKeyCore(entry.path))) {
      sigContractFailCore(`manifest file path is not portable across filesystems: ${entry.path}`);
    }
    folded.add(pathFoldKeyCore(entry.path));
  }
  return {
    version: 2,
    bundle_sha256: bundleSha256,
    registry_sha256: sha256Bytes(registryBytes),
    contracts_sha256: sha256Bytes(contractsBytes),
    files: entries,
  };
}

const assertRequiredSignedFiles = (expected: BundleManifestV2): void => {
  for (const required of REQUIRED_SIGNED_FILES) {
    if (!expected.files.some((f) => f.path === required)) sigFailCore(`signed file missing from manifest: ${required}`);
  }
};

export function assertBundleManifestMatchesCore(expected: BundleManifestV2, actual: BundleManifestV2): void {
  assertRequiredSignedFiles(expected);
  if (canonicalizeJcs(expected) === canonicalizeJcs(actual)) return;
  if (expected.bundle_sha256 !== actual.bundle_sha256) sigFailCore("bundle_sha256 mismatch");
  if (expected.registry_sha256 !== actual.registry_sha256) sigFailCore("registry.json hash mismatch");
  if (expected.contracts_sha256 !== actual.contracts_sha256) sigFailCore("contracts.d.ts hash mismatch");
  const actualByPath = new Map(actual.files.map((f) => [f.path, f]));
  for (const file of expected.files) {
    const hit = actualByPath.get(file.path);
    if (hit === undefined) sigFailCore(`signed file missing from bundle: ${file.path}`);
    if (hit.sha256 !== file.sha256 || hit.size !== file.size) sigFailCore(`signed file content mismatch: ${file.path}`);
  }
  const expectedPaths = new Set(expected.files.map((f) => f.path));
  for (const file of actual.files) {
    if (!expectedPaths.has(file.path)) sigFailCore(`unsigned extra file in bundle: ${file.path}`);
  }
  sigFailCore("manifest mismatch");
}

/**
 * Pure manifest build from bundle files with required-file checks.
 * Signing, key loading, trust anchors, and unsigned policy are governance
 * orchestration composed over this and assertBundleManifestMatchesCore.
 */
export function buildBundleManifestFromFilesCore(input: BundleFilesInput, sha256Bytes: (bytes: Uint8Array) => string): BundleManifestV2 {
  const registry = input.files["registry.json"];
  const contracts = input.files["contracts.d.ts"];
  if (registry === undefined) sigContractFailCore("bundle missing registry.json");
  if (contracts === undefined) sigContractFailCore("bundle missing contracts.d.ts");
  if (input.files["vault_refs.json"] === undefined) sigContractFailCore("bundle missing vault_refs.json");
  return buildBundleManifestCore(input.bundleSha256, registry, contracts, input.files, sha256Bytes);
}
