import { dirname, join } from "node:path";
import { parseRegistryJson } from "@capcli/engine";
import {
  ARCHIVE_LIMITS,
  DiagCode,
  type RegistryJson,
  type StagedBundleArtifact,
  type VaultRef,
  assertBundleSha64,
  canonicalizeJcs,
  createCapcliError,
  isArrayOf,
  isVaultRef,
  objectEntries,
  ownPropValue,
  parseJcs,
  utf8Bytes,
} from "@capcli/protocol";
import {
  chmodSync,
  ensureDirSync,
  existsSync,
  readEnvVarStrict,
  removeTreeSync,
  renamePathSync,
  writeBytesFileSync,
} from "@capcli/runtime";
import { newTraceId, readFileBytes, readOptionalTextFile, walkWorktreeEntries, writeAtomicBytes } from "@capcli/runtime";
const bundleDirMatches = (dir: string, staged: StagedBundleArtifact): boolean => {
  try {
    const regText = readOptionalTextFile(join(dir, "registry.json"));
    const dtsText = readOptionalTextFile(join(dir, "contracts.d.ts"));
    if (regText === null || dtsText === null) return false;
    const reg = parseRegistryJson(regText);
    if (reg.bundle_sha256 !== staged.bundle_sha256) return false;
    if (dtsText !== staged.contracts_dts) return false;
    for (const [rel, bytes] of objectEntries(staged.cell_js_files)) {
      const existing = readFileBytes(join(dir, rel), bytes.byteLength + 1);
      if (existing.byteLength !== bytes.byteLength) return false;
      for (let i = 0; i < bytes.byteLength; i += 1) if (existing[i] !== bytes[i]) return false;
    }
    const expected = new Set([
      "registry.json",
      "contracts.d.ts",
      "vault_refs.json",
      "bundle.sig.json",
      ...Object.keys(staged.cell_js_files),
    ]);
    return walkWorktreeEntries(dir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS }).every((entry) => expected.has(entry.path));
  } catch {
    return false;
  }
};
export function materializeBundleDirAdapter(bundlesDir: string, staged: StagedBundleArtifact): void {
  assertBundleSha64(staged.bundle_sha256, "engine");
  const finalDir = join(bundlesDir, staged.bundle_sha256);
  if (existsSync(finalDir) && bundleDirMatches(finalDir, staged)) return;
  ensureDirSync(bundlesDir, { recursive: true });
  const tmpDir = join(bundlesDir, `.${staged.bundle_sha256}.tmp-${newTraceId()}`);
  ensureDirSync(tmpDir, { recursive: true });
  try {
    writeAtomicBytes(join(tmpDir, "registry.json"), utf8Bytes(canonicalizeJcs(staged.registry)));
    writeAtomicBytes(join(tmpDir, "contracts.d.ts"), utf8Bytes(staged.contracts_dts));
    writeAtomicBytes(join(tmpDir, "vault_refs.json"), utf8Bytes(canonicalizeJcs(staged.vault_refs)));
    for (const [rel, bytes] of objectEntries(staged.cell_js_files)) {
      const dest = join(tmpDir, rel);
      ensureDirSync(dirname(dest), { recursive: true });
      writeAtomicBytes(dest, bytes);
    }
    if (existsSync(finalDir)) {
      const staleDir = join(bundlesDir, `.${staged.bundle_sha256}.stale-${newTraceId()}`);
      renamePathSync(finalDir, staleDir);
      try {
        renamePathSync(tmpDir, finalDir);
      } catch (err) {
        renamePathSync(staleDir, finalDir);
        throw err;
      }
      removeTreeSync(staleDir, { recursive: true, force: true });
    } else {
      renamePathSync(tmpDir, finalDir);
    }
  } catch (err) {
    removeTreeSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

export function readStagedBundleDirAdapter(bundlesDir: string, bundleSha: string): StagedBundleArtifact {
  assertBundleSha64(bundleSha, "caller");
  const dir = join(bundlesDir, bundleSha);
  const regText = readOptionalTextFile(join(dir, "registry.json"));
  const contractsDts = readOptionalTextFile(join(dir, "contracts.d.ts"));
  if (!existsSync(dir)) {
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `staged bundle ${bundleSha} missing: ${dir} does not exist; run capcli verify first`,
      culprit: "caller",
    });
  }
  if (regText === null) {
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `staged bundle ${bundleSha} missing registry.json in ${dir}; re-run capcli verify`,
      culprit: "caller",
    });
  }
  if (contractsDts === null) {
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `staged bundle ${bundleSha} missing contracts.d.ts in ${dir}; re-run capcli verify`,
      culprit: "caller",
    });
  }
  const registry: RegistryJson = parseRegistryJson(regText);
  if (registry.bundle_sha256 !== bundleSha)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `bundle sha mismatch for ${bundleSha}`, culprit: "engine" });
  const refsText = readOptionalTextFile(join(dir, "vault_refs.json"));
  const rawRefs = refsText !== null ? parseJcs(refsText) : [];
  const vaultRefs: VaultRef[] = isArrayOf(rawRefs)
    ? rawRefs.flatMap((x): VaultRef[] => (typeof x === "string" && isVaultRef(x) ? [x] : []))
    : [];
  const files: Record<string, Uint8Array> = {};
  const dirFiles: Record<string, Uint8Array> = {};
  for (const entry of walkWorktreeEntries(dir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) {
    dirFiles[entry.path] = entry.bytes;
    if ((entry.path.startsWith("cells/") && entry.path.endsWith(".js")) || (entry.path.startsWith("views/") && entry.path.endsWith(".sql")))
      files[entry.path] = entry.bytes;
  }
  const artifact: StagedBundleArtifact = {
    bundle_sha256: registry.bundle_sha256,
    bundle_dir: dir,
    registry,
    contracts_dts: contractsDts,
    cell_js_files: files,
    vault_refs: vaultRefs,
  };
  Object.assign(artifact, {
    bundle_sig_json: readOptionalTextFile(join(dir, "bundle.sig.json")),
    bundle_dir_files: dirFiles,
    bundle_registry_text: regText,
  });
  return artifact;
}

export const writeContractsDtsAdapter = (destFile: string, contractsDts: string): void =>
  writeAtomicBytes(destFile, utf8Bytes(contractsDts), { mode: 0o600 });

export const promotePublicSdkContractsAdapter = (bundlesDir: string, contractsDts: string): void =>
  writeContractsDtsAdapter(join(dirname(bundlesDir), "sdk", "contracts.d.ts"), contractsDts);

interface BundleTrustEnv {
  readonly pinnedPublicKey: string | undefined;
  readonly signingKeyPath: string | undefined;
  readonly allowUnsigned: boolean;
}

export function readBundleTrustEnvAdapter(): BundleTrustEnv {
  const pinned = readEnvVarStrict("CAPCLI_BUNDLE_PUBKEY", "set it to the pinned Ed25519 public key (base64 SPKI DER or PEM) or unset it");
  const signingKeyPath = readEnvVarStrict(
    "CAPCLI_BUNDLE_SIGNING_KEY",
    "set it to the bundle signing key path or unset it to use <state>/private/keys/bundle-signing.key",
  );
  const allowUnsignedRaw = readEnvVarStrict(
    "CAPCLI_ALLOW_UNSIGNED_BUNDLE",
    "set it to 1 to accept unsigned bundles outside prod, 0 to reject them, or unset it",
  );
  if (allowUnsignedRaw !== undefined && allowUnsignedRaw !== "0" && allowUnsignedRaw !== "1") {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `CAPCLI_ALLOW_UNSIGNED_BUNDLE must be 0 or 1 (found ${JSON.stringify(allowUnsignedRaw)})`,
      culprit: "caller",
    });
  }
  return {
    pinnedPublicKey: pinned,
    signingKeyPath,
    allowUnsigned: allowUnsignedRaw === "1",
  };
}

export function readInstanceEnvAdapter(stateDir: string | null): string | undefined {
  if (stateDir === null) return undefined;
  const text = readOptionalTextFile(join(stateDir, "private", "instance.json"));
  if (text === null) return undefined;
  try {
    const raw = parseJcs(text);
    if (typeof raw === "object" && raw !== null && !isArrayOf(raw)) {
      const env = ownPropValue(raw, "env");
      return typeof env === "string" ? env : undefined;
    }
    return undefined;
  } catch {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `instance.json is not valid JSON: ${join(stateDir, "private", "instance.json")}`,
      culprit: "caller",
    });
  }
}
export const localBundleSigningKeyPathAdapter = (stateDir: string): string => join(stateDir, "private", "keys", "bundle-signing.key");

export const stateDirFromBundlesDirAdapter = (bundlesDir: string): string => dirname(dirname(bundlesDir));

export const readBundleSigningKeyAdapter: typeof readOptionalTextFile = readOptionalTextFile;

export function writeBundleSigningKeyAdapter(keyPath: string, privateKeyPem: string): void {
  ensureDirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  writeBytesFileSync(keyPath, privateKeyPem, { mode: 0o600, flag: "wx" });
  chmodSync(keyPath, 0o600);
}

export function writeBundleSigAdapter(bundleDir: string, sigJson: string): void {
  writeAtomicBytes(join(bundleDir, "bundle.sig.json"), utf8Bytes(sigJson));
}

export const readBundleSigTextAdapter = (bundleDir: string): string | null => readOptionalTextFile(join(bundleDir, "bundle.sig.json"));

export function readBundleDirFilesAdapter(bundleDir: string): Readonly<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  for (const entry of walkWorktreeEntries(bundleDir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) out[entry.path] = entry.bytes;
  return out;
}
