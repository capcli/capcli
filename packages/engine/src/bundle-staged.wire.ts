import {
  DiagCode,
  type RuntimeEnv,
  type StagedBundleArtifact,
  type VaultRef,
  assertSha256Hex,
  canonicalizeJcs,
  cmpLex,
  failCore,
  isArrayOf,
  objectValues,
  parseJcs,
  utf8Bytes,
} from "@capcli/protocol";
import { joinPath, parentDir, pathExists, readOptionalTextFile, walkArchiveEntries } from "@capcli/runtime";
import { resolveBundleTrust, signBundleFiles, verifyBundleFiles } from "./bundle-trust.wire.js";
import { BUNDLE_SIG_FILENAME } from "./bundle.wire.js";
import { parseStagedRegistryJson } from "./store.wire.js";

export interface SignedStagedBundle extends StagedBundleArtifact {
  readonly bundle_sig_json?: string | null | undefined;
  readonly bundle_unsigned?: boolean | undefined;
}

export interface StagedBundleDirBytes {
  readonly dir: string;
  readonly registry_text: string;
  readonly contracts_dts: string;
  readonly vault_refs_text: string | null;
  readonly sig_text: string | null;
  readonly cell_js_files: Readonly<Record<string, Uint8Array>>;
}

export function readStagedBundleDir(bundlesDir: string, bundleSha: string): StagedBundleDirBytes {
  assertSha256Hex(bundleSha, "caller");
  const dir = joinPath(bundlesDir, bundleSha);
  if (!pathExists(dir)) {
    failCore(DiagCode.E_NEEDS_INPUT, `staged bundle ${bundleSha} missing: ${dir} does not exist; run capcli verify first`, "caller");
  }
  const registry_text = readOptionalTextFile(joinPath(dir, "registry.json"));
  if (registry_text === null) {
    failCore(DiagCode.E_NEEDS_INPUT, `staged bundle ${bundleSha} missing registry.json in ${dir}; re-run capcli verify`, "caller");
  }
  const contracts_dts = readOptionalTextFile(joinPath(dir, "contracts.d.ts"));
  if (contracts_dts === null) {
    failCore(DiagCode.E_NEEDS_INPUT, `staged bundle ${bundleSha} missing contracts.d.ts in ${dir}; re-run capcli verify`, "caller");
  }
  const cell_js_files: Record<string, Uint8Array> = {};
  for (const entry of walkArchiveEntries(dir)) {
    if (
      (entry.path.startsWith("cells/") && entry.path.endsWith(".js")) ||
      (entry.path.startsWith("views/") && entry.path.endsWith(".sql"))
    ) {
      cell_js_files[entry.path] = entry.bytes;
    } else if (!["registry.json", "contracts.d.ts", "vault_refs.json", BUNDLE_SIG_FILENAME].includes(entry.path)) {
      failCore(
        DiagCode.E_CONTRACT_VIOLATION,
        `staged bundle ${bundleSha} carries unexpected file ${entry.path}; refusing unverified bundle bytes`,
        "caller",
      );
    }
  }
  return {
    dir,
    registry_text,
    contracts_dts,
    vault_refs_text: readOptionalTextFile(joinPath(dir, "vault_refs.json")),
    sig_text: readOptionalTextFile(joinPath(dir, BUNDLE_SIG_FILENAME)),
    cell_js_files,
  };
}

export const stateDirFromBundlesDir = (bundlesDir: string): string => parentDir(parentDir(bundlesDir));

export const readBundleSigText = (bundleDir: string): string | null => readOptionalTextFile(joinPath(bundleDir, BUNDLE_SIG_FILENAME));

const stagedBundleFiles = (staged: SignedStagedBundle): Readonly<Record<string, Uint8Array>> => ({
  ...staged.cell_js_files,
  "registry.json": utf8Bytes(canonicalizeJcs(staged.registry)),
  "contracts.d.ts": utf8Bytes(staged.contracts_dts),
  "vault_refs.json": utf8Bytes(canonicalizeJcs(staged.vault_refs)),
});

export function signStagedBundle(stateDir: string, staged: SignedStagedBundle, runtimeEnv: RuntimeEnv): string {
  return signBundleFiles(
    { bundle_sha256: staged.bundle_sha256, files: stagedBundleFiles(staged) },
    resolveBundleTrust(stateDir, "apply", runtimeEnv),
  );
}

export function verifyStagedBundleSignature(
  staged: SignedStagedBundle,
  stateDir: string | null,
  runtimeEnv: RuntimeEnv,
): { readonly unsigned: boolean; readonly sig_text: string | null } {
  const sig_text = staged.bundle_sig_json ?? readBundleSigText(staged.bundle_dir);
  const result = verifyBundleFiles(
    { bundle_sha256: staged.bundle_sha256, files: stagedBundleFiles(staged), sig_text },
    resolveBundleTrust(stateDir, "apply", runtimeEnv),
  );
  return { unsigned: result.unsigned, sig_text };
}

const parseVaultRefsText = (text: string, bundleSha: string): readonly VaultRef[] => {
  let parsed: unknown;
  try {
    parsed = parseJcs(text);
  } catch {
    parsed = null;
  }
  if (!isArrayOf(parsed) || !parsed.every((ref): ref is VaultRef => typeof ref === "string" && ref.startsWith("vault://")))
    failCore(
      DiagCode.E_SCHEMA_DRIFT,
      `staged bundle ${bundleSha} vault_refs.json is not a vault ref list; refusing tampered bundle bytes`,
      "caller",
    );
  return [...new Set(parsed)].sort(cmpLex);
};

export function loadStagedBundle(bundlesDir: string, bundleSha: string, runtimeEnv: RuntimeEnv): SignedStagedBundle {
  const bytes = readStagedBundleDir(bundlesDir, bundleSha);
  const registry = parseStagedRegistryJson(bytes.registry_text, bundleSha);
  const registryVaultRefs: readonly VaultRef[] = [...new Set(objectValues(registry.resources).flatMap((res) => res.vault_refs))].sort(
    cmpLex,
  );
  const vault_refs = bytes.vault_refs_text === null ? registryVaultRefs : parseVaultRefsText(bytes.vault_refs_text, bundleSha);
  if (registryVaultRefs.some((ref) => !vault_refs.includes(ref))) {
    failCore(
      DiagCode.E_SCHEMA_DRIFT,
      `staged bundle ${bundleSha} vault_refs.json omits registry vault refs; refusing tampered bundle bytes`,
      "caller",
    );
  }
  const staged: SignedStagedBundle = {
    bundle_sha256: registry.bundle_sha256,
    bundle_dir: bytes.dir,
    registry,
    contracts_dts: bytes.contracts_dts,
    cell_js_files: bytes.cell_js_files,
    vault_refs,
    bundle_sig_json: bytes.sig_text,
  };
  const { unsigned } = verifyStagedBundleSignature(staged, stateDirFromBundlesDir(bundlesDir), runtimeEnv);
  return { ...staged, bundle_unsigned: unsigned };
}

export function verifyHydratedBundleDir(
  bundlesDir: string,
  bundleSha: string,
  registryText: string,
  contracts_dts: string,
  vault_refs: readonly VaultRef[],
  runtimeEnv: RuntimeEnv,
): void {
  const dir = joinPath(bundlesDir, bundleSha);
  const diskFiles: Record<string, Uint8Array> = {};
  for (const entry of walkArchiveEntries(dir)) diskFiles[entry.path] = entry.bytes;
  const files = {
    ...diskFiles,
    "registry.json": utf8Bytes(registryText),
    "contracts.d.ts": utf8Bytes(contracts_dts),
    "vault_refs.json": utf8Bytes(canonicalizeJcs(vault_refs)),
  };
  verifyBundleFiles(
    { bundle_sha256: bundleSha, files, sig_text: readBundleSigText(dir) },
    resolveBundleTrust(stateDirFromBundlesDir(bundlesDir), "hydrate", runtimeEnv),
  );
}
