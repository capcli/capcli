import { BUNDLE_SIG_FILENAME } from "@capcli/engine";
import {
  ARCHIVE_LIMITS,
  DiagCode,
  type StagedBundleArtifact,
  assertBundleSha64,
  canonicalizeJcs,
  createCapcliError,
  isJcsObject,
  objectEntries,
  parseJcs,
  utf8Bytes,
} from "@capcli/protocol";
import {
  dirname,
  ensureDir,
  join,
  newTraceId,
  pathExists,
  readEnvVarStrict,
  readFileBytes,
  readOptionalTextFile,
  removeTree,
  rename,
  stderrLog,
  walkWorktreeEntries,
  writeAtomicBytes,
} from "@capcli/runtime";

/**
 * Dumb bundle-directory bytes. Registry/schema parsing belongs to the caller
 * (engine registry parser injected at the wire boundary); this module only
 * reads/writes files and compares byte identity.
 */
const PUBLIC_FILE_MODE = 0o644;

const registryShaOfText = (regText: string): string | null => {
  try {
    const raw: unknown = parseJcs(regText);
    return isJcsObject(raw) && typeof raw["bundle_sha256"] === "string" ? raw["bundle_sha256"] : null;
  } catch {
    return null;
  }
};

const bundleDirMatches = (dir: string, staged: StagedBundleArtifact): boolean => {
  try {
    const regText = readOptionalTextFile(join(dir, "registry.json"));
    const dtsText = readOptionalTextFile(join(dir, "contracts.d.ts"));
    if (regText === null || dtsText === null) return false;
    if (registryShaOfText(regText) !== staged.bundle_sha256) return false;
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
      BUNDLE_SIG_FILENAME,
      ...Object.keys(staged.cell_js_files),
    ]);
    return walkWorktreeEntries(dir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS }).every((entry) => expected.has(entry.path));
  } catch {
    return false;
  }
};

export function materializeBundleDir(bundlesDir: string, staged: StagedBundleArtifact): void {
  assertBundleSha64(staged.bundle_sha256, "engine");
  const finalDir = join(bundlesDir, staged.bundle_sha256);
  if (pathExists(finalDir) && bundleDirMatches(finalDir, staged)) return;
  ensureDir(bundlesDir);
  const tmpDir = join(bundlesDir, `.${staged.bundle_sha256}.tmp-${newTraceId()}`);
  ensureDir(tmpDir);
  try {
    writeAtomicBytes(join(tmpDir, "registry.json"), utf8Bytes(canonicalizeJcs(staged.registry)), { mode: PUBLIC_FILE_MODE });
    writeAtomicBytes(join(tmpDir, "contracts.d.ts"), utf8Bytes(staged.contracts_dts), { mode: PUBLIC_FILE_MODE });
    writeAtomicBytes(join(tmpDir, "vault_refs.json"), utf8Bytes(canonicalizeJcs(staged.vault_refs)), { mode: PUBLIC_FILE_MODE });
    for (const [rel, bytes] of objectEntries(staged.cell_js_files)) {
      const dest = join(tmpDir, rel);
      ensureDir(dirname(dest));
      writeAtomicBytes(dest, bytes, { mode: PUBLIC_FILE_MODE });
    }
    if (pathExists(finalDir)) {
      const staleDir = join(bundlesDir, `.${staged.bundle_sha256}.stale-${newTraceId()}`);
      rename(finalDir, staleDir);
      try {
        rename(tmpDir, finalDir);
      } catch (err) {
        rename(staleDir, finalDir);
        throw err;
      }
      // The new bundle is already in place; a busy stale dir (Windows
      // EBUSY) must not fail materialization. Orphaned .stale-* dirs are
      // inert and removable by hand.
      try {
        removeTree(staleDir);
      } catch (cleanupErr) {
        stderrLog("bundle_stale_cleanup_failed", { dir: staleDir, error: String(cleanupErr) });
      }
    } else {
      rename(tmpDir, finalDir);
    }
  } catch (err) {
    try {
      removeTree(tmpDir);
    } catch (cleanupErr) {
      // Cleanup failure never masks the materialization error.
      stderrLog("bundle_tmp_cleanup_failed", { dir: tmpDir, error: String(cleanupErr) });
    }
    throw err;
  }
}

interface StagedBundleDirBytes {
  readonly dir: string;
  readonly registryText: string;
  readonly contractsDts: string;
  readonly vaultRefsText: string | null;
  readonly sigText: string | null;
  readonly cellJsFiles: Readonly<Record<string, Uint8Array>>;
  readonly dirFiles: Readonly<Record<string, Uint8Array>>;
}

export function readStagedBundleDir(bundlesDir: string, bundleSha: string): StagedBundleDirBytes {
  assertBundleSha64(bundleSha, "caller");
  const dir = join(bundlesDir, bundleSha);
  if (!pathExists(dir)) {
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `staged bundle ${bundleSha} missing: ${dir} does not exist; run capcli verify first`,
      culprit: "caller",
    });
  }
  const registryText = readOptionalTextFile(join(dir, "registry.json"));
  if (registryText === null) {
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `staged bundle ${bundleSha} missing registry.json in ${dir}; re-run capcli verify`,
      culprit: "caller",
    });
  }
  const contractsDts = readOptionalTextFile(join(dir, "contracts.d.ts"));
  if (contractsDts === null) {
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `staged bundle ${bundleSha} missing contracts.d.ts in ${dir}; re-run capcli verify`,
      culprit: "caller",
    });
  }
  const cellJsFiles: Record<string, Uint8Array> = {};
  const dirFiles: Record<string, Uint8Array> = {};
  for (const entry of walkWorktreeEntries(dir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) {
    dirFiles[entry.path] = entry.bytes;
    if ((entry.path.startsWith("cells/") && entry.path.endsWith(".js")) || (entry.path.startsWith("views/") && entry.path.endsWith(".sql")))
      cellJsFiles[entry.path] = entry.bytes;
  }
  return {
    dir,
    registryText,
    contractsDts,
    vaultRefsText: readOptionalTextFile(join(dir, "vault_refs.json")),
    sigText: readOptionalTextFile(join(dir, BUNDLE_SIG_FILENAME)),
    cellJsFiles,
    dirFiles,
  };
}

/** Worktree/sdk contracts copy: mode 0600 on POSIX; Windows ACL governs there. */
export const writeContractsDts = (destFile: string, contractsDts: string): void =>
  writeAtomicBytes(destFile, utf8Bytes(contractsDts), { mode: 0o600 });

export const promotePublicSdkContracts = (bundlesDir: string, contractsDts: string): void =>
  writeContractsDts(join(dirname(bundlesDir), "sdk", "contracts.d.ts"), contractsDts);

interface BundleTrustEnv {
  readonly pinnedPublicKey: string | undefined;
  readonly signingKeyPath: string | undefined;
  readonly allowUnsigned: boolean;
}

export function readBundleTrustEnv(): BundleTrustEnv {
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

export function readInstanceEnv(stateDir: string | null): string | undefined {
  if (stateDir === null) return undefined;
  const text = readOptionalTextFile(join(stateDir, "private", "instance.json"));
  if (text === null) return undefined;
  try {
    const raw: unknown = parseJcs(text);
    return isJcsObject(raw) && typeof raw["env"] === "string" ? raw["env"] : undefined;
  } catch {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `instance.json is not valid JSON: ${join(stateDir, "private", "instance.json")}`,
      culprit: "caller",
    });
  }
}

export const localBundleSigningKeyPath = (stateDir: string): string => join(stateDir, "private", "keys", "bundle-signing.key");

export const stateDirFromBundlesDir = (bundlesDir: string): string => dirname(dirname(bundlesDir));

export function writeBundleSig(bundleDir: string, sigJson: string): void {
  writeAtomicBytes(join(bundleDir, BUNDLE_SIG_FILENAME), utf8Bytes(sigJson), { mode: PUBLIC_FILE_MODE });
}

export const readBundleSigText = (bundleDir: string): string | null => readOptionalTextFile(join(bundleDir, BUNDLE_SIG_FILENAME));

export function readBundleDirFiles(bundleDir: string): Readonly<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  for (const entry of walkWorktreeEntries(bundleDir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) out[entry.path] = entry.bytes;
  return out;
}
