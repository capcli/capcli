import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type RegistryJson,
  type StagedBundleArtifact,
  type VaultRef,
  assertBundleSha64,
  createCapcliError,
} from "@capcli/protocol";
import { readFileBytesAdapter, writeFileAtomicAdapter, walkSafeDirAdapter } from "@capcli/engine";
import { parseJcs } from "@capcli/sdk";
import { parseRegistryJson } from "./registry-json.core";

const WALK_SKIP_DIRS = new Set([".capcli", ".git", "node_modules"]);
const SNAPSHOT_LABEL_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const bundleDirMatches = (dir: string, staged: StagedBundleArtifact): boolean => {
  try {
    const reg = parseRegistryJson(readFileSync(join(dir, "registry.json"), "utf8"));
    if (reg.bundle_sha256 !== staged.bundle_sha256) return false;
    if (readFileSync(join(dir, "contracts.d.ts"), "utf8") !== staged.contracts_dts) return false;
    for (const [rel, bytes] of Object.entries(staged.cell_js_files)) {
      const existing = readFileBytesAdapter(join(dir, rel), bytes.byteLength + 1);
      if (existing.byteLength !== bytes.byteLength) return false;
      for (let i = 0; i < bytes.byteLength; i += 1) if (existing[i] !== bytes[i]) return false;
    }
    return true;
  } catch {
    return false;
  }
};

export function materializeBundleDirAdapter(bundlesDir: string, staged: StagedBundleArtifact): void {
  assertBundleSha64(staged.bundle_sha256, "engine");
  const finalDir = join(bundlesDir, staged.bundle_sha256);
  if (existsSync(finalDir)) {
    if (bundleDirMatches(finalDir, staged)) return;
    throw createCapcliError("E_SCHEMA_DRIFT", `existing bundle dir ${staged.bundle_sha256} contents mismatch staged artifact`, "engine");
  }
  mkdirSync(bundlesDir, { recursive: true });
  const tmpDir = join(bundlesDir, `.${staged.bundle_sha256}.tmp-${process.pid}-${crypto.randomUUID()}`);
  mkdirSync(tmpDir, { recursive: true });
  try {
    writeFileAtomicAdapter(join(tmpDir, "registry.json"), new TextEncoder().encode(JSON.stringify(staged.registry)));
    writeFileAtomicAdapter(join(tmpDir, "contracts.d.ts"), new TextEncoder().encode(staged.contracts_dts));
    writeFileAtomicAdapter(join(tmpDir, "vault_refs.json"), new TextEncoder().encode(JSON.stringify(staged.vault_refs)));
    for (const [rel, bytes] of Object.entries(staged.cell_js_files)) {
      const dest = join(tmpDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileAtomicAdapter(dest, bytes);
    }
    try {
      renameOrThrow(tmpDir, finalDir);
    } catch {
      if (!existsSync(finalDir)) throw createCapcliError("E_IO_UPSTREAM", `failed publishing bundle ${staged.bundle_sha256}`, "engine");
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

function renameOrThrow(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err));
  }
}

export function readStagedBundleDirAdapter(bundlesDir: string, bundleSha: string): StagedBundleArtifact {
  assertBundleSha64(bundleSha, "caller");
  const dir = join(bundlesDir, bundleSha);
  const regPath = join(dir, "registry.json");
  const dtsPath = join(dir, "contracts.d.ts");
  if (!existsSync(dir) || !existsSync(regPath) || !existsSync(dtsPath)) {
    throw createCapcliError("E_NEEDS_INPUT", `staged bundle ${bundleSha} incomplete or missing`, "caller");
  }
  const registry: RegistryJson = parseRegistryJson(readFileSync(regPath, "utf8"));
  if (registry.bundle_sha256 !== bundleSha)
    throw createCapcliError("E_SCHEMA_DRIFT", `bundle sha mismatch for ${bundleSha}`, "engine");
  const contractsDts = readFileSync(dtsPath, "utf8");
  const rawRefs = existsSync(join(dir, "vault_refs.json")) ? parseJcs(readFileSync(join(dir, "vault_refs.json"), "utf8")) : [];
  const vaultRefs: VaultRef[] = Array.isArray(rawRefs)
    ? rawRefs.flatMap((x): VaultRef[] => (typeof x === "string" && x.startsWith("vault://") ? [`vault://${x.slice(8)}`] : []))
    : [];
  const files: Record<string, Uint8Array> = {};
  for (const entry of walkSafeDirAdapter(dir, { skipDirs: WALK_SKIP_DIRS })) {
    if ((entry.path.startsWith("cells/") && entry.path.endsWith(".js")) || (entry.path.startsWith("views/") && entry.path.endsWith(".sql")))
      files[entry.path] = entry.bytes;
  }
  return {
    bundle_sha256: registry.bundle_sha256,
    bundle_dir: dir,
    registry,
    contracts_dts: contractsDts,
    cell_js_files: files,
    vault_refs: vaultRefs,
  };
}

export const writeContractsDtsAdapter = (destFile: string, contractsDts: string): void =>
  writeFileAtomicAdapter(destFile, new TextEncoder().encode(contractsDts), { mode: 0o600 });

export const promotePublicSdkContractsAdapter = (bundlesDir: string, contractsDts: string): void =>
  writeContractsDtsAdapter(join(dirname(bundlesDir), "sdk", "contracts.d.ts"), contractsDts);

export function cloneSnapshotFileAdapter(srcPath: string, destDir: string, label: string): string {
  if (!SNAPSHOT_LABEL_RE.test(label)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid snapshot label ${label}`, "engine");
  mkdirSync(destDir, { recursive: true });
  const dest = join(destDir, `${label}.db`);
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(`${dest}${suffix}`)) unlinkSync(`${dest}${suffix}`);
  copyFileSync(srcPath, dest);
  return dest;
}
