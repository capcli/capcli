import { hexOfBytesCore, utf8Bytes } from "@capcli/protocol";
import type { VaultCache, VaultFileFingerprint } from "./driver.types.js";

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

export function isEncryptedVaultBytesCore(bytes: Uint8Array): boolean {
  return bytes.byteLength >= VAULT_MAGIC.byteLength && VAULT_MAGIC.every((byte, i) => bytes[i] === byte);
}

export function createVaultCacheCore(): VaultCache {
  return { secrets: new Map(), envSourceLogged: new Set(), leakForms: new Map() };
}

export function readVaultCacheCore(cache: VaultCache, cacheKey: string, fingerprint: VaultFileFingerprint): string | null {
  const hit = cache.secrets.get(cacheKey);
  if (hit === undefined) return null;
  const fp = hit.fingerprint;
  const matches =
    fp.ino === fingerprint.ino && fp.size === fingerprint.size && fp.mtimeNs === fingerprint.mtimeNs && fp.sha256 === fingerprint.sha256;
  return matches ? hit.value : null;
}

export const primaryVaultEnvKeyCore = (rel: string): string => `CAPCLI_SECRET_V2_${hexOfBytesCore(utf8Bytes(rel), true)}`;
