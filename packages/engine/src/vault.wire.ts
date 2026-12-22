import { type VaultRef, assertSafeRelativePath, createCapcliError } from "@capcli/protocol";
import { readConfinedBytesAdapter, writeFileAtomicAdapter } from "./fs-safe.adapter.js";
import { nowMsAdapter } from "./runtime.adapter.js";
import {
  type VaultKeys,
  clearVaultCacheAdapter,
  decryptVaultSecretAdapter,
  deleteVaultCacheAdapter,
  encryptVaultSecretAdapter,
  fingerprintVaultFileAdapter,
  isEncryptedVaultBytesAdapter,
  listVaultEnvKeysAdapter,
  loadVaultKeysAdapter,
  readVaultCacheAdapter,
  readVaultEnvAdapter,
  vaultBackendFromEnvAdapter,
  writeVaultCacheAdapter,
} from "./vault.adapter.js";

const MAX_SECRET_BYTES = 65_536;
const MAX_VAULT_FILE_BYTES = MAX_SECRET_BYTES + 1_024;

export interface VaultOptions {
  readonly backend?: "env_or_host_store" | "aes256gcm" | undefined;
}

const vaultRelPath = (ref: VaultRef): string => assertSafeRelativePath(ref.replace(/^vault:\/\//, ""));
const vaultRoot = (stateDir: string): string => `${stateDir}/private/vault`;
const legacyEnvKey = (rel: string): string => `CAPCLI_SECRET_${rel.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
const primaryEnvKey = (rel: string): string =>
  `CAPCLI_SECRET_V2_${[...new TextEncoder().encode(rel)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase()}`;

const decodePrimaryEnvKey = (envKey: string): string | null => {
  const hex = envKey.slice("CAPCLI_SECRET_V2_".length);
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9A-F]+$/.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.byteLength; i += 1) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};

const assertNoLegacyCollision = (rels: readonly string[]): void => {
  for (const rel of rels) {
    if (readVaultEnvAdapter(primaryEnvKey(rel)) !== undefined || readVaultEnvAdapter(legacyEnvKey(rel)) === undefined) continue;
    const batchCollision = rels.some((other) => other !== rel && legacyEnvKey(other) === legacyEnvKey(rel));
    const envCollision = listVaultEnvKeysAdapter("CAPCLI_SECRET_V2_").some((envKey) => {
      const other = decodePrimaryEnvKey(envKey);
      return other !== null && other !== rel && legacyEnvKey(other) === legacyEnvKey(rel);
    });
    if (batchCollision || envCollision) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `legacy vault env key collision for ${rel}; use ${primaryEnvKey(rel)}`, "caller");
    }
  }
};

const resolveEnvSecret = (rel: string): string | undefined =>
  readVaultEnvAdapter(primaryEnvKey(rel)) ?? readVaultEnvAdapter(legacyEnvKey(rel));

const backendOf = (opts: VaultOptions, keys: VaultKeys | null): "env_or_host_store" | "aes256gcm" =>
  opts.backend ?? vaultBackendFromEnvAdapter() ?? (keys !== null ? "aes256gcm" : "env_or_host_store");

const migratePlaintext = (stateDir: string, rel: string, value: string, keys: VaultKeys, cacheKey: string): string => {
  const encrypted = encryptVaultSecretAdapter(value, rel, keys);
  const filePath = `${vaultRoot(stateDir)}/${rel}`;
  writeFileAtomicAdapter(filePath, encrypted, { mode: 0o600 });
  writeVaultCacheAdapter(cacheKey, value, fingerprintVaultFileAdapter(filePath, encrypted));
  return value;
};

const resolveFileSecret = (stateDir: string, ref: VaultRef, rel: string, opts: VaultOptions): string => {
  const keys = loadVaultKeysAdapter(stateDir);
  const backend = backendOf(opts, keys);
  const filePath = `${vaultRoot(stateDir)}/${rel}`;
  const bytes = readConfinedBytesAdapter(vaultRoot(stateDir), rel, MAX_VAULT_FILE_BYTES);
  const cacheKey = `${stateDir}\0${ref}`;
  const fingerprint = fingerprintVaultFileAdapter(filePath, bytes);
  const cached = readVaultCacheAdapter(cacheKey, fingerprint);
  if (cached !== null) return cached;
  if (isEncryptedVaultBytesAdapter(bytes)) {
    const value = decryptVaultSecretAdapter(bytes, rel, keys);
    if (value.length === 0) throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${ref}`, "caller");
    writeVaultCacheAdapter(cacheKey, value, fingerprint);
    return value;
  }
  const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r?\n$/, "");
  if (value.length === 0) throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${ref}`, "caller");
  if (backend === "aes256gcm") {
    if (keys === null)
      throw createCapcliError("E_MISSING_SECRET", "aes256gcm vault backend requires CAPCLI_VAULT_KEY or vault key file", "caller");
    return migratePlaintext(stateDir, rel, value, keys, cacheKey);
  }
  writeVaultCacheAdapter(cacheKey, value, fingerprint);
  return value;
};

export function resolveVaultSecrets(
  vaultRefs: readonly VaultRef[],
  stateDir: string,
  _nowMs: number = nowMsAdapter(),
  opts: VaultOptions = {},
): Readonly<Record<string, string>> {
  const rels = vaultRefs.map((ref) => vaultRelPath(ref));
  assertNoLegacyCollision(rels);
  const out: Record<string, string> = {};
  vaultRefs.forEach((ref, i) => {
    const rel = rels[i] ?? vaultRelPath(ref);
    out[ref] = resolveEnvSecret(rel) ?? resolveFileSecret(stateDir, ref, rel, opts);
  });
  return out;
}

export function writeVaultSecret(stateDir: string, vaultRef: VaultRef, secretValue: string, opts: VaultOptions = {}): void {
  if (secretValue.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `empty secret for ${vaultRef}`, "caller");
  if (new TextEncoder().encode(secretValue).byteLength > MAX_SECRET_BYTES) {
    throw createCapcliError("E_EGRESS_OVERFLOW", `vault secret ${vaultRef} exceeds ${MAX_SECRET_BYTES} bytes`, "caller");
  }
  const rel = vaultRelPath(vaultRef);
  const keys = loadVaultKeysAdapter(stateDir);
  const backend = backendOf(opts, keys);
  if (backend === "aes256gcm" && keys === null) {
    throw createCapcliError("E_MISSING_SECRET", "aes256gcm vault backend requires CAPCLI_VAULT_KEY or vault key file", "caller");
  }
  const bytes =
    backend === "aes256gcm" && keys !== null ? encryptVaultSecretAdapter(secretValue, rel, keys) : new TextEncoder().encode(secretValue);
  writeFileAtomicAdapter(`${vaultRoot(stateDir)}/${rel}`, bytes, { mode: 0o600 });
  deleteVaultCacheAdapter(`${stateDir}\0${vaultRef}`);
}

export function reloadVaultCache(vaultRefs: readonly VaultRef[], stateDir: string, opts: VaultOptions = {}): number {
  clearVaultCacheAdapter();
  resolveVaultSecrets(vaultRefs, stateDir, nowMsAdapter(), opts);
  return vaultRefs.length;
}
