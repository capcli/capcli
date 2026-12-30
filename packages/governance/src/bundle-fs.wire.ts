import { BUNDLE_SIG_FILENAME } from "@capcli/engine";
import {
  DiagCode,
  type StagedBundleArtifact,
  assertBundleSha64,
  canonicalizeJcs,
  createCapcliError,
  objectEntries,
  utf8Bytes,
} from "@capcli/protocol";
import {
  ensureDir,
  joinPath,
  newTraceId,
  parentDir,
  pathExists,
  readFileBytes,
  readOptionalTextFile,
  removeTree,
  rename,
  walkWorktreeEntries,
  writeAtomicBytes,
  writeStderrJsonLog,
} from "@capcli/runtime";

const PUBLIC_FILE_MODE = 0o644;

const bundleDirMatches = (dir: string, staged: StagedBundleArtifact): boolean => {
  try {
    const regText = readOptionalTextFile(joinPath(dir, "registry.json"));
    const dtsText = readOptionalTextFile(joinPath(dir, "contracts.d.ts"));
    const vaultRefsText = readOptionalTextFile(joinPath(dir, "vault_refs.json"));
    if (regText === null || dtsText === null || vaultRefsText === null) return false;
    if (regText !== canonicalizeJcs(staged.registry)) return false;
    if (dtsText !== staged.contracts_dts) return false;
    if (vaultRefsText !== canonicalizeJcs(staged.vault_refs)) return false;
    for (const [rel, bytes] of objectEntries(staged.cell_js_files)) {
      const existing = readFileBytes(joinPath(dir, rel), { maxBytes: bytes.byteLength + 1 });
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
    return walkWorktreeEntries(dir).every((entry) => expected.has(entry.path));
  } catch {
    return false;
  }
};

export function materializeBundleDir(bundlesDir: string, staged: StagedBundleArtifact): void {
  assertBundleSha64(staged.bundle_sha256, "engine");
  const finalDir = joinPath(bundlesDir, staged.bundle_sha256);
  if (pathExists(finalDir) && bundleDirMatches(finalDir, staged)) return;
  ensureDir(bundlesDir);
  const tmpDir = joinPath(bundlesDir, `.${staged.bundle_sha256}.tmp-${newTraceId()}`);
  ensureDir(tmpDir);
  try {
    writeAtomicBytes(joinPath(tmpDir, "registry.json"), utf8Bytes(canonicalizeJcs(staged.registry)), { mode: PUBLIC_FILE_MODE });
    writeAtomicBytes(joinPath(tmpDir, "contracts.d.ts"), utf8Bytes(staged.contracts_dts), { mode: PUBLIC_FILE_MODE });
    writeAtomicBytes(joinPath(tmpDir, "vault_refs.json"), utf8Bytes(canonicalizeJcs(staged.vault_refs)), { mode: PUBLIC_FILE_MODE });
    for (const [rel, bytes] of objectEntries(staged.cell_js_files)) {
      const dest = joinPath(tmpDir, rel);
      ensureDir(parentDir(dest));
      writeAtomicBytes(dest, bytes, { mode: PUBLIC_FILE_MODE });
    }
    if (pathExists(finalDir)) {
      const staleDir = joinPath(bundlesDir, `.${staged.bundle_sha256}.stale-${newTraceId()}`);
      rename(finalDir, staleDir);
      try {
        rename(tmpDir, finalDir);
      } catch (err) {
        rename(staleDir, finalDir);
        throw err;
      }
      try {
        removeTree(staleDir);
      } catch (cleanupErr) {
        writeStderrJsonLog("bundle_stale_cleanup_failed", { dir: staleDir, error: String(cleanupErr) });
      }
    } else {
      rename(tmpDir, finalDir);
    }
  } catch (err) {
    try {
      removeTree(tmpDir);
    } catch (cleanupErr) {
      writeStderrJsonLog("bundle_tmp_cleanup_failed", { dir: tmpDir, error: String(cleanupErr) });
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
}

export function readStagedBundleDir(bundlesDir: string, bundleSha: string): StagedBundleDirBytes {
  assertBundleSha64(bundleSha, "caller");
  const dir = joinPath(bundlesDir, bundleSha);
  if (!pathExists(dir)) {
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `staged bundle ${bundleSha} missing: ${dir} does not exist; run capcli verify first`,
      culprit: "caller",
    });
  }
  const registryText = readOptionalTextFile(joinPath(dir, "registry.json"));
  if (registryText === null) {
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `staged bundle ${bundleSha} missing registry.json in ${dir}; re-run capcli verify`,
      culprit: "caller",
    });
  }
  const contractsDts = readOptionalTextFile(joinPath(dir, "contracts.d.ts"));
  if (contractsDts === null) {
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `staged bundle ${bundleSha} missing contracts.d.ts in ${dir}; re-run capcli verify`,
      culprit: "caller",
    });
  }
  const cellJsFiles: Record<string, Uint8Array> = {};
  for (const entry of walkWorktreeEntries(dir)) {
    if (
      (entry.path.startsWith("cells/") && entry.path.endsWith(".js")) ||
      (entry.path.startsWith("views/") && entry.path.endsWith(".sql"))
    ) {
      cellJsFiles[entry.path] = entry.bytes;
    } else if (!["registry.json", "contracts.d.ts", "vault_refs.json", BUNDLE_SIG_FILENAME].includes(entry.path)) {
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `staged bundle ${bundleSha} carries unexpected file ${entry.path}; refusing unverified bundle bytes`,
        culprit: "caller",
      });
    }
  }
  return {
    dir,
    registryText,
    contractsDts,
    vaultRefsText: readOptionalTextFile(joinPath(dir, "vault_refs.json")),
    sigText: readOptionalTextFile(joinPath(dir, BUNDLE_SIG_FILENAME)),
    cellJsFiles,
  };
}

export const writeContractsDts = (destFile: string, contractsDts: string): void =>
  writeAtomicBytes(destFile, utf8Bytes(contractsDts), { mode: 0o600 });

export const promotePublicSdkContracts = (bundlesDir: string, contractsDts: string): void =>
  writeContractsDts(joinPath(parentDir(bundlesDir), "sdk", "contracts.d.ts"), contractsDts);

export function readBundleDirFiles(bundleDir: string): Readonly<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  for (const entry of walkWorktreeEntries(bundleDir)) out[entry.path] = entry.bytes;
  return out;
}

export const stateDirFromBundlesDir = (bundlesDir: string): string => parentDir(parentDir(bundlesDir));

export function writeBundleSig(bundleDir: string, sigJson: string): void {
  writeAtomicBytes(joinPath(bundleDir, BUNDLE_SIG_FILENAME), utf8Bytes(sigJson), { mode: PUBLIC_FILE_MODE });
}

export const readBundleSigText = (bundleDir: string): string | null => readOptionalTextFile(joinPath(bundleDir, BUNDLE_SIG_FILENAME));
