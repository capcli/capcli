import type { VaultBackend, VaultRef } from "@capcli/protocol";
import { readConfinedBytesAdapter } from "./fs-safe.adapter.js";
import { ensureLegacyPlaintextMarkerAdapter, ensureVaultKeyFileAdapter, listVaultFileRefsAdapter } from "./vault-files.adapter.js";
import {
  type NormalizedVaultBackend,
  clearVaultCacheAdapter,
  decryptVaultSecretAdapter,
  isEncryptedVaultBytesAdapter,
} from "./vault.adapter.js";
import {
  type VaultOptions,
  assertVaultBackendKeyReady,
  isMissingVaultFileError,
  loadVaultKeys,
  resolveVaultBackend,
  resolveVaultFileSecret,
  resolveVaultSecretsWithSources,
  rewriteEncryptedVaultSecret,
  vaultCacheKeyOf,
  vaultRelPathOf,
  vaultRootOf,
} from "./vault.wire.js";

const MAX_VAULT_FILE_BYTES = 65_536 + 1_024;

export function assertVaultBackendReady(stateDir: string, backend?: VaultBackend): NormalizedVaultBackend {
  const keys = loadVaultKeys(stateDir);
  const resolved = resolveVaultBackend({ backend }, keys);
  assertVaultBackendKeyReady(resolved, keys);
  if (resolved === "plaintext") ensureLegacyPlaintextMarkerAdapter(stateDir);
  return resolved;
}

export function ensureVaultKeyFile(stateDir: string): string {
  return ensureVaultKeyFileAdapter(stateDir);
}

export interface ReloadVaultResult {
  readonly reloadedCount: number;
  readonly envSourcedRefs: readonly string[];
  readonly backend: NormalizedVaultBackend;
}

export function reloadVaultCacheDetailed(vaultRefs: readonly VaultRef[], stateDir: string, opts: VaultOptions = {}): ReloadVaultResult {
  clearVaultCacheAdapter();
  const keys = loadVaultKeys(stateDir);
  const backend = resolveVaultBackend(opts, keys);
  assertVaultBackendKeyReady(backend, keys);
  const resolved = resolveVaultSecretsWithSources(vaultRefs, stateDir, opts);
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
      bytes = readConfinedBytesAdapter(vaultRootOf(stateDir), rel, MAX_VAULT_FILE_BYTES);
    } catch (err) {
      if (isMissingVaultFileError(err instanceof Error ? err : null)) continue;
      throw err;
    }
    if (!isEncryptedVaultBytesAdapter(bytes)) {
      resolveVaultFileSecret(stateDir, ref, rel, backend, keys);
      continue;
    }
    const decrypted = decryptVaultSecretAdapter(bytes, rel, keys);
    if (decrypted.usedPreviousKey) {
      rewriteEncryptedVaultSecret(stateDir, rel, decrypted.value, keys, vaultCacheKeyOf(stateDir, ref, backend, keys));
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
