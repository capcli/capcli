import {
  CapcliDomainError,
  DiagCode,
  type EngineStoreHandle,
  type VaultBackend,
  type VaultRef,
  createCapcliError,
  utf8Bytes,
} from "@capcli/protocol";
import { readConfinedBytes, writeAtomicBytes } from "@capcli/runtime";
import type { ResolvedVaultSecrets, VaultOptions, VaultSecretSource } from "./driver.types.js";
import { handleCaches } from "./sqlite-pool.adapter.js";
import { assertNoLegacyVaultEnvCollisionCore } from "./vault-env.core.js";
import { clearLegacyMarkerIfMigratedAdapter, ensureLegacyPlaintextMarkerAdapter, listVaultFileRefsAdapter } from "./vault-files.adapter.js";
import {
  MAX_SECRET_BYTES,
  MAX_VAULT_FILE_BYTES,
  assertVaultBackendKeyReady,
  isMissingVaultFileError,
  loadVaultKeys,
  resolveEnvSecret,
  resolveVaultBackend,
  resolveVaultFileSecret,
  rewriteEncryptedVaultSecret,
  vaultCacheKeyOf,
  vaultRelPathOf,
  vaultRootOf,
} from "./vault-internal.wire.js";
import { type NormalizedVaultBackend, type VaultCache, createVaultCacheCore, isEncryptedVaultBytesCore } from "./vault-policy.core.js";
import {
  decryptVaultSecretAdapter,
  encryptVaultSecretAdapter,
  listVaultEnvKeysAdapter,
  logEnvSecretSourceOnceAdapter,
  readVaultEnvAdapter,
} from "./vault.adapter.js";
export { ensureVaultKeyFile } from "./vault-files.adapter.js";

/** Per-handle vault cache slot accessor; callers holding a store handle share one cache across resolves. */
export const vaultCacheOf = (store: EngineStoreHandle): VaultCache => handleCaches(store).vaultCache;

export function resolveVaultSecretsWithSources(
  vaultRefs: readonly VaultRef[],
  stateDir: string,
  opts: VaultOptions = {},
  cache: VaultCache = createVaultCacheCore(),
): ResolvedVaultSecrets {
  const rels = vaultRefs.map((ref) => vaultRelPathOf(ref));
  assertNoLegacyVaultEnvCollisionCore(rels, readVaultEnvAdapter, listVaultEnvKeysAdapter, (rel, primaryKey) =>
    createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `legacy vault env key collision for ${rel}; use ${primaryKey}`,
      culprit: "caller",
    }),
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
      logEnvSecretSourceOnceAdapter(cache, ref, backend);
      return;
    }
    values[ref] = resolveVaultFileSecret({ stateDir, ref, rel, backend, keys, cache });
    sources[ref] = "vault_file";
  });
  return { values, sources };
}

export function resolveVaultSecrets(
  vaultRefs: readonly VaultRef[],
  stateDir: string,
  opts: VaultOptions = {},
  cache: VaultCache = createVaultCacheCore(),
): Readonly<Record<string, string>> {
  return resolveVaultSecretsWithSources(vaultRefs, stateDir, opts, cache).values;
}

function assertVaultKeyMatchesExisting(stateDir: string, keys: NonNullable<ReturnType<typeof loadVaultKeys>>): void {
  for (const rel of listVaultFileRefsAdapter(stateDir)) {
    let bytes: Uint8Array;
    try {
      bytes = readConfinedBytes(vaultRootOf(stateDir), rel, MAX_VAULT_FILE_BYTES);
    } catch (err) {
      if (isMissingVaultFileError(err instanceof Error ? err : null)) continue;
      throw err;
    }
    if (!isEncryptedVaultBytesCore(bytes)) continue;
    try {
      decryptVaultSecretAdapter(bytes, rel, keys);
    } catch (err) {
      if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_MISSING_SECRET) {
        throw createCapcliError({
          code: DiagCode.E_MISSING_SECRET,
          remedy: `vault key does not match existing encrypted vault secret vault://${rel}; refusing secret-set with a different key. Set CAPCLI_VAULT_KEY to the original key, or set CAPCLI_VAULT_KEY to the new key plus CAPCLI_VAULT_KEY_PREVIOUS to the original key and run capcli permit secret-reload to re-encrypt first`,
          culprit: "caller",
        });
      }
      throw err;
    }
  }
}

export function writeVaultSecret(
  stateDir: string,
  vaultRef: VaultRef,
  secretValue: string,
  opts: VaultOptions = {},
  cache: VaultCache = createVaultCacheCore(),
): void {
  if (secretValue.length === 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `empty secret for ${vaultRef}`, culprit: "caller" });
  if (utf8Bytes(secretValue).byteLength > MAX_SECRET_BYTES) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `vault secret ${vaultRef} exceeds ${MAX_SECRET_BYTES} bytes`,
      culprit: "caller",
    });
  }
  const rel = vaultRelPathOf(vaultRef);
  const keys = loadVaultKeys(stateDir);
  const backend = resolveVaultBackend(opts, keys);
  assertVaultBackendKeyReady(backend, keys);
  if (backend === "plaintext") ensureLegacyPlaintextMarkerAdapter(stateDir);
  if (backend === "aes256gcm" && keys !== null) assertVaultKeyMatchesExisting(stateDir, keys);
  const bytes = backend === "aes256gcm" && keys !== null ? encryptVaultSecretAdapter(secretValue, rel, keys) : utf8Bytes(secretValue);
  writeAtomicBytes(`${vaultRootOf(stateDir)}/${rel}`, bytes, { mode: 0o600 });
  if (backend === "aes256gcm") clearLegacyMarkerIfMigratedAdapter(stateDir);
  cache.secrets.delete(vaultCacheKeyOf(stateDir, vaultRef, backend, keys));
}

export function assertVaultBackendReady(stateDir: string, backend?: VaultBackend): NormalizedVaultBackend {
  const keys = loadVaultKeys(stateDir);
  const resolved = resolveVaultBackend({ backend }, keys);
  assertVaultBackendKeyReady(resolved, keys);
  if (resolved === "plaintext") ensureLegacyPlaintextMarkerAdapter(stateDir);
  return resolved;
}

export interface ReloadVaultResult {
  readonly reloadedCount: number;
  readonly envSourcedRefs: readonly string[];
  readonly backend: NormalizedVaultBackend;
}

export function reloadVaultCacheDetailed(
  vaultRefs: readonly VaultRef[],
  stateDir: string,
  opts: VaultOptions = {},
  cache: VaultCache = createVaultCacheCore(),
): ReloadVaultResult {
  cache.secrets.clear();
  const keys = loadVaultKeys(stateDir);
  const backend = resolveVaultBackend(opts, keys);
  assertVaultBackendKeyReady(backend, keys);
  if (backend === "aes256gcm" && keys !== null) {
    for (const rel of listVaultFileRefsAdapter(stateDir)) {
      resolveVaultFileSecret({ stateDir, ref: `vault://${rel}`, rel, backend, keys, cache });
    }
    clearLegacyMarkerIfMigratedAdapter(stateDir);
  }
  const resolved = resolveVaultSecretsWithSources(vaultRefs, stateDir, opts, cache);
  return {
    reloadedCount: vaultRefs.length,
    envSourcedRefs: vaultRefs.filter((ref) => resolved.sources[ref] === "env"),
    backend,
  };
}

export function reloadVaultCache(vaultRefs: readonly VaultRef[], stateDir: string, opts: VaultOptions = {}): number {
  return reloadVaultCacheDetailed(vaultRefs, stateDir, opts).reloadedCount;
}

export function rotateVaultSecrets(
  vaultRefs: readonly VaultRef[],
  stateDir: string,
  opts: VaultOptions = {},
  cache: VaultCache = createVaultCacheCore(),
): { readonly rotatedCount: number; readonly backend: NormalizedVaultBackend } {
  const keys = loadVaultKeys(stateDir);
  const backend = resolveVaultBackend(opts, keys);
  assertVaultBackendKeyReady(backend, keys);
  if (backend !== "aes256gcm" || keys === null) return { rotatedCount: 0, backend };
  let rotatedCount = 0;
  for (const ref of vaultRefs) {
    const rel = vaultRelPathOf(ref);
    let bytes: Uint8Array;
    try {
      bytes = readConfinedBytes(vaultRootOf(stateDir), rel, MAX_VAULT_FILE_BYTES);
    } catch (err) {
      if (isMissingVaultFileError(err instanceof Error ? err : null)) continue;
      throw err;
    }
    if (!isEncryptedVaultBytesCore(bytes)) {
      resolveVaultFileSecret({ stateDir, ref, rel, backend, keys, cache });
      continue;
    }
    const decrypted = decryptVaultSecretAdapter(bytes, rel, keys);
    if (decrypted.usedPreviousKey) {
      rewriteEncryptedVaultSecret({
        stateDir,
        rel,
        value: decrypted.value,
        keys,
        cacheKey: vaultCacheKeyOf(stateDir, ref, backend, keys),
        cache,
      });
      rotatedCount += 1;
    }
  }
  return { rotatedCount, backend };
}

export function rotateAllVaultSecrets(
  stateDir: string,
  opts: VaultOptions = {},
): { readonly rotatedCount: number; readonly backend: NormalizedVaultBackend } {
  const refs = listVaultFileRefsAdapter(stateDir).map((rel): VaultRef => `vault://${rel}`);
  return rotateVaultSecrets(refs, stateDir, opts);
}

export function resolveAllVaultLiterals(
  stateDir: string,
  extraRefs: readonly VaultRef[] = [],
  opts: VaultOptions = {},
  cache: VaultCache = createVaultCacheCore(),
): readonly string[] {
  const keys = loadVaultKeys(stateDir);
  const backend = resolveVaultBackend(opts, keys);
  assertVaultBackendKeyReady(backend, keys);
  const fileRels = listVaultFileRefsAdapter(stateDir);
  const literals: string[] = [];
  const push = (value: string | undefined): void => {
    if (value !== undefined && value.length > 0 && !literals.includes(value)) literals.push(value);
  };
  for (const rel of fileRels) {
    push(resolveEnvSecret(rel, `vault://${rel}`));
    push(resolveVaultFileSecret({ stateDir, ref: `vault://${rel}`, rel, backend, keys, cache }));
  }
  const fileRefSet = new Set<string>(fileRels.map((rel) => `vault://${rel}`));
  for (const ref of extraRefs) {
    if (fileRefSet.has(ref)) continue;
    try {
      push(resolveVaultSecrets([ref], stateDir, opts, cache)[ref]);
    } catch (err) {
      if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_MISSING_SECRET) continue;
      throw err;
    }
  }
  return literals;
}
