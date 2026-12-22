import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { newUuid, parseRegistryJson, readFileBytes, readOptionalFileText, walkSafeDir, writeFileAtomic } from "@capcli/engine";
import {
  ARCHIVE_LIMITS,
  type RegistryJson,
  type StagedBundleArtifact,
  type VaultRef,
  assertBundleSha64,
  assertEntityId,
  canonicalizeJcs,
  createCapcliError,
  isVaultRef,
  parseJcs,
} from "@capcli/protocol";
const bundleDirMatches = (dir: string, staged: StagedBundleArtifact): boolean => {
  try {
    const regText = readOptionalFileText(join(dir, "registry.json"));
    const dtsText = readOptionalFileText(join(dir, "contracts.d.ts"));
    if (regText === null || dtsText === null) return false;
    const reg = parseRegistryJson(regText);
    if (reg.bundle_sha256 !== staged.bundle_sha256) return false;
    if (dtsText !== staged.contracts_dts) return false;
    for (const [rel, bytes] of Object.entries(staged.cell_js_files)) {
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
    return walkSafeDir(dir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS }).every((entry) => expected.has(entry.path));
  } catch {
    return false;
  }
};

export function materializeBundleDirAdapter(bundlesDir: string, staged: StagedBundleArtifact): void {
  assertBundleSha64(staged.bundle_sha256, "engine");
  const finalDir = join(bundlesDir, staged.bundle_sha256);
  if (existsSync(finalDir) && bundleDirMatches(finalDir, staged)) return;
  mkdirSync(bundlesDir, { recursive: true });
  const tmpDir = join(bundlesDir, `.${staged.bundle_sha256}.tmp-${newUuid()}`);
  mkdirSync(tmpDir, { recursive: true });
  try {
    const enc = new TextEncoder();
    writeFileAtomic(join(tmpDir, "registry.json"), enc.encode(canonicalizeJcs(staged.registry)));
    writeFileAtomic(join(tmpDir, "contracts.d.ts"), enc.encode(staged.contracts_dts));
    writeFileAtomic(join(tmpDir, "vault_refs.json"), enc.encode(canonicalizeJcs(staged.vault_refs)));
    for (const [rel, bytes] of Object.entries(staged.cell_js_files)) {
      const dest = join(tmpDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileAtomic(dest, bytes);
    }
    if (existsSync(finalDir)) {
      const staleDir = join(bundlesDir, `.${staged.bundle_sha256}.stale-${newUuid()}`);
      renameSync(finalDir, staleDir);
      try {
        renameSync(tmpDir, finalDir);
      } catch (err) {
        renameSync(staleDir, finalDir);
        throw err;
      }
      rmSync(staleDir, { recursive: true, force: true });
    } else {
      renameSync(tmpDir, finalDir);
    }
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

export function readStagedBundleDirAdapter(bundlesDir: string, bundleSha: string): StagedBundleArtifact {
  assertBundleSha64(bundleSha, "caller");
  const dir = join(bundlesDir, bundleSha);
  const regText = readOptionalFileText(join(dir, "registry.json"));
  const contractsDts = readOptionalFileText(join(dir, "contracts.d.ts"));
  if (!existsSync(dir)) {
    throw createCapcliError(
      "E_NEEDS_INPUT",
      `staged bundle ${bundleSha} missing: ${dir} does not exist; run capcli verify first`,
      "caller",
    );
  }
  if (regText === null) {
    throw createCapcliError("E_NEEDS_INPUT", `staged bundle ${bundleSha} missing registry.json in ${dir}; re-run capcli verify`, "caller");
  }
  if (contractsDts === null) {
    throw createCapcliError("E_NEEDS_INPUT", `staged bundle ${bundleSha} missing contracts.d.ts in ${dir}; re-run capcli verify`, "caller");
  }
  const registry: RegistryJson = parseRegistryJson(regText);
  if (registry.bundle_sha256 !== bundleSha) throw createCapcliError("E_SCHEMA_DRIFT", `bundle sha mismatch for ${bundleSha}`, "engine");
  const refsText = readOptionalFileText(join(dir, "vault_refs.json"));
  const rawRefs = refsText !== null ? parseJcs(refsText) : [];
  const vaultRefs: VaultRef[] = Array.isArray(rawRefs)
    ? rawRefs.flatMap((x): VaultRef[] => (typeof x === "string" && isVaultRef(x) ? [x] : []))
    : [];
  const files: Record<string, Uint8Array> = {};
  const dirFiles: Record<string, Uint8Array> = {};
  for (const entry of walkSafeDir(dir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) {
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
    bundle_sig_json: readOptionalFileText(join(dir, "bundle.sig.json")),
    bundle_dir_files: dirFiles,
    bundle_registry_text: regText,
  });
  return artifact;
}

export const writeContractsDtsAdapter = (destFile: string, contractsDts: string): void =>
  writeFileAtomic(destFile, new TextEncoder().encode(contractsDts), { mode: 0o600 });

export const promotePublicSdkContractsAdapter = (bundlesDir: string, contractsDts: string): void =>
  writeContractsDtsAdapter(join(dirname(bundlesDir), "sdk", "contracts.d.ts"), contractsDts);

export function cloneSnapshotFileAdapter(srcPath: string, destDir: string, label: string): string {
  assertEntityId(label, "snapshot label");
  mkdirSync(destDir, { recursive: true });
  const dest = join(destDir, `${label}.db`);
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(`${dest}${suffix}`)) unlinkSync(`${dest}${suffix}`);
  copyFileSync(srcPath, dest);
  return dest;
}

export interface BundleTrustEnv {
  readonly pinnedPublicKey: string | undefined;
  readonly signingKeyPath: string | undefined;
  readonly allowUnsigned: boolean;
}

const strictBundleEnv = (name: string, remedy: string): string | undefined => {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  if (raw.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `${name} is set but empty; ${remedy}`, "caller");
  return raw;
};

export function readBundleTrustEnvAdapter(): BundleTrustEnv {
  const pinned = strictBundleEnv("CAPCLI_BUNDLE_PUBKEY", "set it to the pinned Ed25519 public key (base64 SPKI DER or PEM) or unset it");
  const signingKeyPath = strictBundleEnv(
    "CAPCLI_BUNDLE_SIGNING_KEY",
    "set it to the bundle signing key path or unset it to use <state>/private/keys/bundle-signing.key",
  );
  const allowUnsignedRaw = strictBundleEnv(
    "CAPCLI_ALLOW_UNSIGNED_BUNDLE",
    "set it to 1 to accept unsigned bundles outside prod, 0 to reject them, or unset it",
  );
  if (allowUnsignedRaw !== undefined && allowUnsignedRaw !== "0" && allowUnsignedRaw !== "1") {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `CAPCLI_ALLOW_UNSIGNED_BUNDLE must be 0 or 1 (found ${JSON.stringify(allowUnsignedRaw)})`,
      "caller",
    );
  }
  return {
    pinnedPublicKey: pinned,
    signingKeyPath,
    allowUnsigned: allowUnsignedRaw === "1",
  };
}

export function readInstanceEnvAdapter(stateDir: string | null): string | undefined {
  if (stateDir === null) return undefined;
  const text = readOptionalFileText(join(stateDir, "private", "instance.json"));
  if (text === null) return undefined;
  try {
    const raw = parseJcs(text);
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      const env = Object.getOwnPropertyDescriptor(raw, "env")?.value;
      return typeof env === "string" ? env : undefined;
    }
    return undefined;
  } catch {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `instance.json is not valid JSON: ${join(stateDir, "private", "instance.json")}`,
      "caller",
    );
  }
}

export const localBundleSigningKeyPathAdapter = (stateDir: string): string => join(stateDir, "private", "keys", "bundle-signing.key");

export const stateDirFromBundlesDirAdapter = (bundlesDir: string): string => dirname(dirname(bundlesDir));

export function readBundleSigningKeyAdapter(keyPath: string): string | null {
  return readOptionalFileText(keyPath);
}

export function writeBundleSigningKeyAdapter(keyPath: string, privateKeyPem: string): void {
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  writeFileSync(keyPath, privateKeyPem, { mode: 0o600, flag: "wx" });
  chmodSync(keyPath, 0o600);
}

export function assertBundleSigningKeyModeAdapter(keyPath: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(keyPath);
  } catch {
    throw createCapcliError("E_CONTRACT_VIOLATION", `bundle signing key not found: ${keyPath}`, "caller");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : stat.uid;
  const mode = stat.mode & 0o777;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== uid) {
    throw createCapcliError(
      "E_PERMISSION_DENIED",
      `bundle signing key must be a regular file owned by the current user: ${keyPath}`,
      "caller",
    );
  }
  if ((mode & 0o077) !== 0) {
    throw createCapcliError(
      "E_PERMISSION_DENIED",
      `bundle signing key ${keyPath} must be mode 0600 or stricter (found 0${mode.toString(8)}); run: chmod 600 ${keyPath}`,
      "caller",
    );
  }
}

export function writeBundleSigAdapter(bundleDir: string, sigJson: string): void {
  writeFileAtomic(join(bundleDir, "bundle.sig.json"), new TextEncoder().encode(sigJson));
}

export function readBundleSigTextAdapter(bundleDir: string): string | null {
  return readOptionalFileText(join(bundleDir, "bundle.sig.json"));
}

export function readBundleDirFilesAdapter(bundleDir: string): Readonly<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  for (const entry of walkSafeDir(bundleDir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) out[entry.path] = entry.bytes;
  return out;
}
