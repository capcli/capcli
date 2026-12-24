import { DiagCode, type VaultRef, assertSafeRelativePath, createCapcliError, decodeUtf8 } from "@capcli/protocol";
import { readConfinedBytes, readEnvVarStrict, writeAtomicBytes } from "@capcli/runtime";
import type { VaultOptions } from "./driver.types.js";
import { primaryVaultEnvKeyCore } from "./vault-env.core.js";
import { decodeVaultKeyAdapter, readVaultKeyFileAdapter } from "./vault-files.adapter.js";
import {
  type NormalizedVaultBackend,
  type VaultCache,
  type VaultKeys,
  isEncryptedVaultBytesCore,
  normalizeVaultBackendCore,
  readVaultCacheCore,
} from "./vault-policy.core.js";
import {
  decryptVaultSecretAdapter,
  encryptVaultSecretAdapter,
  fingerprintVaultFileAdapter,
  readVaultEnvRawAdapter,
  vaultBackendFromEnvAdapter,
  vaultKeyMaterialAdapter,
} from "./vault.adapter.js";

export const MAX_SECRET_BYTES = 65_536;
export const MAX_VAULT_FILE_BYTES: number = MAX_SECRET_BYTES + 1_024;

export const vaultRelPathOf = (ref: VaultRef): string => assertSafeRelativePath(ref.replace(/^vault:\/\//, ""));
export const vaultRootOf = (stateDir: string): string => `${stateDir}/private/vault`;
export const resolveEnvSecret = (rel: string, ref: VaultRef): string | undefined => {
  const envKey = primaryVaultEnvKeyCore(rel);
  const raw = readVaultEnvRawAdapter(envKey);
  if (raw !== undefined && raw.length === 0) {
    throw createCapcliError({
      code: DiagCode.E_MISSING_SECRET,
      remedy: `${envKey} is set but empty for ${ref}; set it to the secret value or unset it`,
      culprit: "caller",
    });
  }
  return raw;
};

export function loadVaultKeys(stateDir: string): VaultKeys | null {
  const envKey = readEnvVarStrict(
    "CAPCLI_VAULT_KEY",
    "set it to base64-encoded 32 bytes, point at <state>/private/keys/vault.key, or unset it",
  );
  const previousRaw = readEnvVarStrict(
    "CAPCLI_VAULT_KEY_PREVIOUS",
    "set it to the previous base64-encoded 32-byte key during rotation, or unset it",
  );
  const currentBytes = envKey !== undefined ? decodeVaultKeyAdapter(envKey, "CAPCLI_VAULT_KEY") : readVaultKeyFileAdapter(stateDir);
  if (currentBytes === null) {
    if (previousRaw !== undefined) {
      throw createCapcliError({
        code: DiagCode.E_MISSING_SECRET,
        remedy: "CAPCLI_VAULT_KEY_PREVIOUS is set without a current vault key; set CAPCLI_VAULT_KEY to the new key",
        culprit: "caller",
      });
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
  const configured = opts.backend === undefined ? null : normalizeVaultBackendCore(opts.backend, "instance config vault.backend");
  if (configured !== null && envBackend !== null && configured !== envBackend) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `CAPCLI_VAULT_BACKEND=${envBackend} conflicts with instance config vault.backend=${configured}; align them or unset CAPCLI_VAULT_BACKEND`,
      culprit: "caller",
    });
  }
  return configured ?? envBackend ?? (keys !== null ? "aes256gcm" : "plaintext");
};

export const assertVaultBackendKeyReady = (backend: NormalizedVaultBackend, keys: VaultKeys | null): void => {
  if (backend === "aes256gcm" && keys === null) {
    throw createCapcliError({
      code: DiagCode.E_MISSING_SECRET,
      remedy:
        "vault backend aes256gcm requires a vault key: set CAPCLI_VAULT_KEY to base64-encoded 32 bytes or create <state>/private/keys/vault.key (base64-encoded 32 bytes, mode 0600 or stricter); plaintext storage is never used under aes256gcm",
      culprit: "caller",
    });
  }
};

export const vaultCacheKeyOf = (stateDir: string, ref: VaultRef, backend: NormalizedVaultBackend, keys: VaultKeys | null): string =>
  `${stateDir}\0${ref}\0${backend}\0${keys?.current.id ?? "nokey"}\0${keys?.previous?.id ?? ""}`;

interface RewriteVaultSecretInput {
  readonly stateDir: string;
  readonly rel: string;
  readonly value: string;
  readonly keys: VaultKeys;
  readonly cacheKey: string;
  readonly cache: VaultCache;
}

export const rewriteEncryptedVaultSecret = (input: RewriteVaultSecretInput): string => {
  const { stateDir, rel, value, keys, cacheKey, cache } = input;
  const encrypted = encryptVaultSecretAdapter(value, rel, keys);
  const filePath = `${vaultRootOf(stateDir)}/${rel}`;
  writeAtomicBytes(filePath, encrypted, { mode: 0o600 });
  cache.secrets.set(cacheKey, { value, fingerprint: fingerprintVaultFileAdapter(filePath, encrypted) });
  return value;
};

export const isMissingVaultFileError = (err: Error | null): boolean =>
  err !== null && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR");

interface ResolveVaultFileSecretInput {
  readonly stateDir: string;
  readonly ref: VaultRef;
  readonly rel: string;
  readonly backend: NormalizedVaultBackend;
  readonly keys: VaultKeys | null;
  readonly cache: VaultCache;
}

export const resolveVaultFileSecret = (input: ResolveVaultFileSecretInput): string => {
  const { stateDir, ref, rel, backend, keys, cache } = input;
  assertVaultBackendKeyReady(backend, keys);
  const filePath = `${vaultRootOf(stateDir)}/${rel}`;
  let bytes: Uint8Array;
  try {
    bytes = readConfinedBytes(vaultRootOf(stateDir), rel, MAX_VAULT_FILE_BYTES);
  } catch (err) {
    if (isMissingVaultFileError(err instanceof Error ? err : null)) {
      throw createCapcliError({
        code: DiagCode.E_MISSING_SECRET,
        remedy: `missing vault secret ${ref}; provision it with: capcli permit secret-set ${ref} < secret_file, or set ${primaryVaultEnvKeyCore(rel)}`,
        culprit: "caller",
      });
    }
    throw err;
  }
  const cacheKey = vaultCacheKeyOf(stateDir, ref, backend, keys);
  const fingerprint = fingerprintVaultFileAdapter(filePath, bytes);
  const cached = readVaultCacheCore(cache, cacheKey, fingerprint);
  if (cached !== null) return cached;
  if (isEncryptedVaultBytesCore(bytes)) {
    const decrypted = decryptVaultSecretAdapter(bytes, rel, keys);
    if (decrypted.value.length === 0)
      throw createCapcliError({ code: DiagCode.E_MISSING_SECRET, remedy: `missing vault secret ${ref}`, culprit: "caller" });
    if (decrypted.usedPreviousKey && keys !== null)
      return rewriteEncryptedVaultSecret({ stateDir, rel, value: decrypted.value, keys, cacheKey, cache });
    cache.secrets.set(cacheKey, { value: decrypted.value, fingerprint });
    return decrypted.value;
  }
  if (backend === "aes256gcm") {
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `plaintext vault secret ${ref} found under aes256gcm backend; refusing plaintext substitution. Re-provision it with capcli permit secret-set under the aes256gcm backend, or set vault.backend to plaintext`,
      culprit: "engine",
    });
  }
  let value: string;
  try {
    value = decodeUtf8(bytes).replace(/\r?\n$/, "");
  } catch {
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `vault secret ${ref} is not valid UTF-8 plaintext or encrypted vault data`,
      culprit: "engine",
    });
  }
  if (value.length === 0)
    throw createCapcliError({ code: DiagCode.E_MISSING_SECRET, remedy: `missing vault secret ${ref}`, culprit: "caller" });
  cache.secrets.set(cacheKey, { value, fingerprint });
  return value;
};
