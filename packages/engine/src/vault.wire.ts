import { type VaultBackend, type VaultRef, assertSafeRelativePath, createCapcliError } from "@capcli/protocol";
import { readConfinedBytesAdapter, writeFileAtomicAdapter } from "./fs-safe.adapter.js";
import { nowMsAdapter } from "./runtime.adapter.js";
import { assertNoLegacyVaultEnvCollisionCore, legacyVaultEnvKeyCore, primaryVaultEnvKeyCore } from "./vault-env.core.js";
import {
  clearLegacyMarkerIfMigratedAdapter,
  decodeVaultKeyAdapter,
  ensureLegacyPlaintextMarkerAdapter,
  hasLegacyPlaintextMarkerAdapter,
  readVaultKeyFileAdapter,
} from "./vault-files.adapter.js";
import {
  type NormalizedVaultBackend,
  type VaultFileFingerprint,
  type VaultKeys,
  decryptVaultSecretAdapter,
  deleteVaultCacheAdapter,
  encryptVaultSecretAdapter,
  fingerprintVaultFileAdapter,
  isEncryptedVaultBytesAdapter,
  listVaultEnvKeysAdapter,
  logEnvSecretSourceOnceAdapter,
  normalizeVaultBackendAdapter,
  readVaultCacheAdapter,
  readVaultEnvAdapter,
  readVaultEnvRawAdapter,
  readVaultEnvStrictAdapter,
  vaultBackendFromEnvAdapter,
  vaultKeyMaterialAdapter,
  writeVaultCacheAdapter,
} from "./vault.adapter.js";

const MAX_SECRET_BYTES = 65_536;
const MAX_VAULT_FILE_BYTES = MAX_SECRET_BYTES + 1_024;

export interface VaultOptions {
  readonly backend?: VaultBackend | undefined;
}

export type VaultSecretSource = "env" | "vault_file";

export interface ResolvedVaultSecrets {
  readonly values: Readonly<Record<string, string>>;
  readonly sources: Readonly<Record<string, VaultSecretSource>>;
}

export const vaultRelPathOf = (ref: VaultRef): string => assertSafeRelativePath(ref.replace(/^vault:\/\//, ""));
export const vaultRootOf = (stateDir: string): string => `${stateDir}/private/vault`;
const resolveEnvSecret = (rel: string, ref: VaultRef): string | undefined => {
  for (const envKey of [primaryVaultEnvKeyCore(rel), legacyVaultEnvKeyCore(rel)]) {
    const raw = readVaultEnvRawAdapter(envKey);
    if (raw !== undefined && raw.length === 0) {
      throw createCapcliError(
        "E_MISSING_SECRET",
        `${envKey} is set but empty for ${ref}; set it to the secret value or unset it`,
        "caller",
      );
    }
  }
  return readVaultEnvAdapter(primaryVaultEnvKeyCore(rel)) ?? readVaultEnvAdapter(legacyVaultEnvKeyCore(rel));
};

export function loadVaultKeys(stateDir: string): VaultKeys | null {
  const envKey = readVaultEnvStrictAdapter(
    "CAPCLI_VAULT_KEY",
    "set it to base64-encoded 32 bytes, point at <state>/private/keys/vault.key, or unset it",
  );
  const previousRaw = readVaultEnvStrictAdapter(
    "CAPCLI_VAULT_KEY_PREVIOUS",
    "set it to the previous base64-encoded 32-byte key during rotation, or unset it",
  );
  const currentBytes = envKey !== undefined ? decodeVaultKeyAdapter(envKey, "CAPCLI_VAULT_KEY") : readVaultKeyFileAdapter(stateDir);
  if (currentBytes === null) {
    if (previousRaw !== undefined) {
      throw createCapcliError(
        "E_MISSING_SECRET",
        "CAPCLI_VAULT_KEY_PREVIOUS is set without a current vault key; set CAPCLI_VAULT_KEY to the new key",
        "caller",
      );
    }
    return null;
  }
  const previous =
    previousRaw !== undefined ? vaultKeyMaterialAdapter(decodeVaultKeyAdapter(previousRaw, "CAPCLI_VAULT_KEY_PREVIOUS")) : undefined;
  const current = vaultKeyMaterialAdapter(currentBytes);
  return { current, ...(previous !== undefined && previous.id !== current.id ? { previous } : {}) };
}

export const resolveVaultBackend = (opts: VaultOptions, keys: VaultKeys | null): NormalizedVaultBackend => {
  const envBackend = vaultBackendFromEnvAdapter();
  const configured = opts.backend === undefined ? null : normalizeVaultBackendAdapter(opts.backend, "instance config vault.backend");
  if (configured !== null && envBackend !== null && configured !== envBackend) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `CAPCLI_VAULT_BACKEND=${envBackend} conflicts with instance config vault.backend=${configured}; align them or unset CAPCLI_VAULT_BACKEND`,
      "caller",
    );
  }
  return configured ?? envBackend ?? (keys !== null ? "aes256gcm" : "plaintext");
};

export const assertVaultBackendKeyReady = (backend: NormalizedVaultBackend, keys: VaultKeys | null): void => {
  if (backend === "aes256gcm" && keys === null) {
    throw createCapcliError(
      "E_MISSING_SECRET",
      "vault backend aes256gcm requires a vault key: set CAPCLI_VAULT_KEY to base64-encoded 32 bytes or create <state>/private/keys/vault.key (base64-encoded 32 bytes, mode 0600 or stricter); plaintext storage is never used under aes256gcm",
      "caller",
    );
  }
};

export const vaultCacheKeyOf = (stateDir: string, ref: VaultRef, backend: NormalizedVaultBackend, keys: VaultKeys | null): string =>
  `${stateDir}\0${ref}\0${backend}\0${keys?.current.id ?? "nokey"}\0${keys?.previous?.id ?? ""}`;

export const rewriteEncryptedVaultSecret = (stateDir: string, rel: string, value: string, keys: VaultKeys, cacheKey: string): string => {
  const encrypted = encryptVaultSecretAdapter(value, rel, keys);
  const filePath = `${vaultRootOf(stateDir)}/${rel}`;
  writeFileAtomicAdapter(filePath, encrypted, { mode: 0o600 });
  writeVaultCacheAdapter(cacheKey, value, fingerprintVaultFileAdapter(filePath, encrypted));
  clearLegacyMarkerIfMigratedAdapter(stateDir);
  return value;
};

export const isMissingVaultFileError = (err: Error | null): boolean =>
  err !== null && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR");

export const resolveVaultFileSecret = (
  stateDir: string,
  ref: VaultRef,
  rel: string,
  backend: NormalizedVaultBackend,
  keys: VaultKeys | null,
): string => {
  assertVaultBackendKeyReady(backend, keys);
  const filePath = `${vaultRootOf(stateDir)}/${rel}`;
  let bytes: Uint8Array;
  try {
    bytes = readConfinedBytesAdapter(vaultRootOf(stateDir), rel, MAX_VAULT_FILE_BYTES);
  } catch (err) {
    if (isMissingVaultFileError(err instanceof Error ? err : null)) {
      throw createCapcliError(
        "E_MISSING_SECRET",
        `missing vault secret ${ref}; provision it with: capcli permit secret-set ${ref} < secret_file, or set ${primaryVaultEnvKeyCore(rel)}`,
        "caller",
      );
    }
    throw err;
  }
  const cacheKey = vaultCacheKeyOf(stateDir, ref, backend, keys);
  const fingerprint = fingerprintVaultFileAdapter(filePath, bytes);
  const cached = readVaultCacheAdapter(cacheKey, fingerprint);
  if (cached !== null) return cached;
  if (isEncryptedVaultBytesAdapter(bytes)) {
    const decrypted = decryptVaultSecretAdapter(bytes, rel, keys);
    if (decrypted.value.length === 0) throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${ref}`, "caller");
    if (decrypted.usedPreviousKey && keys !== null) return rewriteEncryptedVaultSecret(stateDir, rel, decrypted.value, keys, cacheKey);
    writeVaultCacheAdapter(cacheKey, decrypted.value, fingerprint);
    return decrypted.value;
  }
  return resolvePlaintextVaultSecret(stateDir, ref, rel, backend, keys, bytes, cacheKey, fingerprint);
};

const resolvePlaintextVaultSecret = (
  stateDir: string,
  ref: VaultRef,
  rel: string,
  backend: NormalizedVaultBackend,
  keys: VaultKeys | null,
  bytes: Uint8Array,
  cacheKey: string,
  fingerprint: VaultFileFingerprint,
): string => {
  let value: string;
  try {
    value = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r?\n$/, "");
  } catch {
    throw createCapcliError("E_SCHEMA_DRIFT", `vault secret ${ref} is not valid UTF-8 plaintext or encrypted vault data`, "engine");
  }
  if (value.length === 0) throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${ref}`, "caller");
  if (backend === "aes256gcm" && keys !== null) {
    if (!hasLegacyPlaintextMarkerAdapter(stateDir)) {
      throw createCapcliError(
        "E_SCHEMA_DRIFT",
        `plaintext vault secret ${ref} found under aes256gcm backend with no legacy plaintext marker; refusing possible plaintext substitution. For a genuine legacy plaintext vault, set vault.backend to plaintext, run capcli permit secret-reload, then set vault.backend to aes256gcm and run capcli permit secret-reload again to migrate`,
        "engine",
      );
    }
    return rewriteEncryptedVaultSecret(stateDir, rel, value, keys, cacheKey);
  }
  ensureLegacyPlaintextMarkerAdapter(stateDir);
  writeVaultCacheAdapter(cacheKey, value, fingerprint);
  return value;
};

export function resolveVaultSecretsWithSources(
  vaultRefs: readonly VaultRef[],
  stateDir: string,
  opts: VaultOptions = {},
): ResolvedVaultSecrets {
  const rels = vaultRefs.map((ref) => vaultRelPathOf(ref));
  assertNoLegacyVaultEnvCollisionCore(rels, readVaultEnvAdapter, listVaultEnvKeysAdapter, (rel, primaryKey) =>
    createCapcliError("E_CONTRACT_VIOLATION", `legacy vault env key collision for ${rel}; use ${primaryKey}`, "caller"),
  );
  const keys = loadVaultKeys(stateDir);
  const backend = resolveVaultBackend(opts, keys);
  assertVaultBackendKeyReady(backend, keys);
  if (backend === "plaintext") ensureLegacyPlaintextMarkerAdapter(stateDir);
  const values: Record<string, string> = {};
  const sources: Record<string, VaultSecretSource> = {};
  vaultRefs.forEach((ref, i) => {
    const rel = rels[i] ?? vaultRelPathOf(ref);
    const envValue = resolveEnvSecret(rel, ref);
    if (envValue !== undefined) {
      values[ref] = envValue;
      sources[ref] = "env";
      logEnvSecretSourceOnceAdapter(ref, backend);
      return;
    }
    values[ref] = resolveVaultFileSecret(stateDir, ref, rel, backend, keys);
    sources[ref] = "vault_file";
  });
  return { values, sources };
}

export function resolveVaultSecrets(
  vaultRefs: readonly VaultRef[],
  stateDir: string,
  _nowMs: number = nowMsAdapter(),
  opts: VaultOptions = {},
): Readonly<Record<string, string>> {
  return resolveVaultSecretsWithSources(vaultRefs, stateDir, opts).values;
}

export function writeVaultSecret(stateDir: string, vaultRef: VaultRef, secretValue: string, opts: VaultOptions = {}): void {
  if (secretValue.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `empty secret for ${vaultRef}`, "caller");
  if (new TextEncoder().encode(secretValue).byteLength > MAX_SECRET_BYTES) {
    throw createCapcliError("E_EGRESS_OVERFLOW", `vault secret ${vaultRef} exceeds ${MAX_SECRET_BYTES} bytes`, "caller");
  }
  const rel = vaultRelPathOf(vaultRef);
  const keys = loadVaultKeys(stateDir);
  const backend = resolveVaultBackend(opts, keys);
  assertVaultBackendKeyReady(backend, keys);
  if (backend === "plaintext") ensureLegacyPlaintextMarkerAdapter(stateDir);
  const bytes =
    backend === "aes256gcm" && keys !== null ? encryptVaultSecretAdapter(secretValue, rel, keys) : new TextEncoder().encode(secretValue);
  writeFileAtomicAdapter(`${vaultRootOf(stateDir)}/${rel}`, bytes, { mode: 0o600 });
  if (backend === "aes256gcm") clearLegacyMarkerIfMigratedAdapter(stateDir);
  deleteVaultCacheAdapter(vaultCacheKeyOf(stateDir, vaultRef, backend, keys));
}
