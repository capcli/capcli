import { DiagCode, createCapcliError, utf8Bytes } from "@capcli/protocol";

export const VAULT_MAGIC: Uint8Array = utf8Bytes("CAPVLT01");
export const KEY_ID_BYTES = 16;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;
export const HEADER_BYTES: number = VAULT_MAGIC.byteLength + KEY_ID_BYTES + NONCE_BYTES + TAG_BYTES;

export interface VaultKeyMaterial {
  readonly id: string;
  readonly key: Uint8Array;
}

export interface VaultKeys {
  readonly current: VaultKeyMaterial;
  readonly previous?: VaultKeyMaterial | undefined;
}

export interface VaultFileFingerprint {
  readonly ino: number;
  readonly size: number;
  readonly mtimeNs: string;
  readonly sha256: string;
}

export type NormalizedVaultBackend = "plaintext" | "aes256gcm";

export function normalizeVaultBackendCore(raw: string, source: string): NormalizedVaultBackend {
  if (raw === "aes256gcm") return "aes256gcm";
  if (raw === "plaintext" || raw === "env_or_host_store") return "plaintext";
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `invalid vault backend in ${source}: ${JSON.stringify(raw)}; valid backends: aes256gcm, plaintext (legacy alias env_or_host_store)`,
    culprit: "caller",
  });
}

export function isEncryptedVaultBytesCore(bytes: Uint8Array): boolean {
  return bytes.byteLength >= VAULT_MAGIC.byteLength && VAULT_MAGIC.every((byte, i) => bytes[i] === byte);
}

export interface VaultCachedSecret {
  readonly value: string;
  readonly fingerprint: VaultFileFingerprint;
}

/** Per-handle vault secret cache + logged-once set; owned by the store handle, never a module global. */
export interface VaultCache {
  readonly secrets: Map<string, VaultCachedSecret>;
  readonly envSourceLogged: Set<string>;
}

export function createVaultCacheCore(): VaultCache {
  return { secrets: new Map(), envSourceLogged: new Set() };
}

/** Pure cache probe: returns the cached secret only when the file fingerprint still matches. */
export function readVaultCacheCore(cache: VaultCache, cacheKey: string, fingerprint: VaultFileFingerprint): string | null {
  const hit = cache.secrets.get(cacheKey);
  if (hit === undefined) return null;
  const fp = hit.fingerprint;
  const matches =
    fp.ino === fingerprint.ino && fp.size === fingerprint.size && fp.mtimeNs === fingerprint.mtimeNs && fp.sha256 === fingerprint.sha256;
  return matches ? hit.value : null;
}
