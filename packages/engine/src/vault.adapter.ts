import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { createCapcliError } from "@capcli/protocol";

const VAULT_MAGIC = new TextEncoder().encode("CAPVLT01");
const KEY_ID_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = VAULT_MAGIC.byteLength + KEY_ID_BYTES + NONCE_BYTES + TAG_BYTES;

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

interface CachedSecret {
  readonly value: string;
  readonly fingerprint: VaultFileFingerprint;
}

const CACHE = new Map<string, CachedSecret>();
const ENV_SOURCE_LOGGED = new Set<string>();

export function clearVaultCacheAdapter(): void {
  CACHE.clear();
}

export function deleteVaultCacheAdapter(cacheKey: string): void {
  CACHE.delete(cacheKey);
}

export function readVaultEnvAdapter(envKey: string): string | undefined {
  const val = process.env[envKey];
  return val !== undefined && val.length > 0 ? val : undefined;
}

export function readVaultEnvStrictAdapter(envKey: string, remedy: string): string | undefined {
  const val = process.env[envKey];
  if (val === undefined) return undefined;
  if (val.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `${envKey} is set but empty; ${remedy}`, "caller");
  return val;
}

export function readVaultEnvRawAdapter(envKey: string): string | undefined {
  return process.env[envKey];
}

export function listVaultEnvKeysAdapter(prefix: string): readonly string[] {
  return Object.keys(process.env).filter((name) => name.startsWith(prefix));
}

export type NormalizedVaultBackend = "plaintext" | "aes256gcm";

export function normalizeVaultBackendAdapter(raw: string, source: string): NormalizedVaultBackend {
  if (raw === "aes256gcm") return "aes256gcm";
  if (raw === "plaintext" || raw === "env_or_host_store") return "plaintext";
  throw createCapcliError(
    "E_CONTRACT_VIOLATION",
    `invalid vault backend in ${source}: ${JSON.stringify(raw)}; valid backends: aes256gcm, plaintext (legacy alias env_or_host_store)`,
    "caller",
  );
}

export function vaultBackendFromEnvAdapter(): NormalizedVaultBackend | null {
  const raw = readVaultEnvStrictAdapter("CAPCLI_VAULT_BACKEND", "set it to aes256gcm or plaintext, or unset it");
  return raw === undefined ? null : normalizeVaultBackendAdapter(raw, "CAPCLI_VAULT_BACKEND");
}

export function fingerprintVaultFileAdapter(filePath: string, bytes: Uint8Array): VaultFileFingerprint {
  const stat = lstatSync(filePath, { bigint: true });
  return {
    ino: Number(stat.ino),
    size: Number(stat.size),
    mtimeNs: String(stat.mtimeNs),
    sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
  };
}

const sameFingerprint = (a: VaultFileFingerprint, b: VaultFileFingerprint): boolean =>
  a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.sha256 === b.sha256;

export function readVaultCacheAdapter(cacheKey: string, fingerprint: VaultFileFingerprint): string | null {
  const hit = CACHE.get(cacheKey);
  return hit !== undefined && sameFingerprint(hit.fingerprint, fingerprint) ? hit.value : null;
}

export function writeVaultCacheAdapter(cacheKey: string, value: string, fingerprint: VaultFileFingerprint): void {
  CACHE.set(cacheKey, { value, fingerprint });
}

export function logEnvSecretSourceOnceAdapter(ref: string, backend: string): boolean {
  const key = `${ref}\0${backend}`;
  if (ENV_SOURCE_LOGGED.has(key)) return false;
  ENV_SOURCE_LOGGED.add(key);
  process.stderr.write(`${JSON.stringify({ event: "vault_secret_source", vault_ref: ref, source: "env", backend })}\n`);
  return true;
}

export const vaultKeyMaterialAdapter = (key: Uint8Array): VaultKeyMaterial => ({
  id: createHash("sha256").update(key).digest("hex").slice(0, KEY_ID_BYTES),
  key,
});

export function isEncryptedVaultBytesAdapter(bytes: Uint8Array): boolean {
  return bytes.byteLength >= VAULT_MAGIC.byteLength && VAULT_MAGIC.every((byte, i) => bytes[i] === byte);
}

export function encryptVaultSecretAdapter(plaintext: string, relPath: string, keys: VaultKeys): Uint8Array {
  const nonce = new Uint8Array(randomBytes(NONCE_BYTES));
  const cipher = createCipheriv("aes-256-gcm", keys.current.key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(new TextEncoder().encode(relPath));
  const cipherParts = [new Uint8Array(cipher.update(plaintext, "utf8")), new Uint8Array(cipher.final())];
  const ciphertext = new Uint8Array(cipherParts.reduce((sum, part) => sum + part.byteLength, 0));
  ciphertext.set(cipherParts[0] ?? new Uint8Array(), 0);
  ciphertext.set(cipherParts[1] ?? new Uint8Array(), cipherParts[0]?.byteLength ?? 0);
  const tag = new Uint8Array(cipher.getAuthTag());
  const out = new Uint8Array(HEADER_BYTES + ciphertext.byteLength);
  out.set(VAULT_MAGIC, 0);
  out.set(new TextEncoder().encode(keys.current.id), VAULT_MAGIC.byteLength);
  out.set(nonce, VAULT_MAGIC.byteLength + KEY_ID_BYTES);
  out.set(tag, VAULT_MAGIC.byteLength + KEY_ID_BYTES + NONCE_BYTES);
  out.set(ciphertext, HEADER_BYTES);
  return out;
}

export interface DecryptedVaultSecret {
  readonly value: string;
  readonly usedPreviousKey: boolean;
}

export function decryptVaultSecretAdapter(bytes: Uint8Array, relPath: string, keys: VaultKeys | null): DecryptedVaultSecret {
  if (keys === null) {
    throw createCapcliError(
      "E_MISSING_SECRET",
      "encrypted vault secret requires CAPCLI_VAULT_KEY or <state>/private/keys/vault.key",
      "caller",
    );
  }
  if (bytes.byteLength < HEADER_BYTES || !isEncryptedVaultBytesAdapter(bytes)) {
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt encrypted vault secret", "engine");
  }
  let keyId: string;
  try {
    keyId = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(VAULT_MAGIC.byteLength, VAULT_MAGIC.byteLength + KEY_ID_BYTES));
  } catch {
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt encrypted vault secret", "engine");
  }
  const material = [keys.current, keys.previous].find((entry) => entry !== undefined && entry.id === keyId);
  if (material === undefined) {
    throw createCapcliError(
      "E_MISSING_SECRET",
      "vault secret was encrypted with a different vault key; set CAPCLI_VAULT_KEY to the original key, or set CAPCLI_VAULT_KEY to the new key plus CAPCLI_VAULT_KEY_PREVIOUS to the original key and run capcli permit secret-reload to re-encrypt",
      "caller",
    );
  }
  const nonce = bytes.subarray(VAULT_MAGIC.byteLength + KEY_ID_BYTES, VAULT_MAGIC.byteLength + KEY_ID_BYTES + NONCE_BYTES);
  const tag = bytes.subarray(VAULT_MAGIC.byteLength + KEY_ID_BYTES + NONCE_BYTES, HEADER_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", material.key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(new TextEncoder().encode(relPath));
    decipher.setAuthTag(tag);
    const plainParts = [new Uint8Array(decipher.update(bytes.subarray(HEADER_BYTES))), new Uint8Array(decipher.final())];
    const plain = new Uint8Array(plainParts.reduce((sum, part) => sum + part.byteLength, 0));
    plain.set(plainParts[0] ?? new Uint8Array(), 0);
    plain.set(plainParts[1] ?? new Uint8Array(), plainParts[0]?.byteLength ?? 0);
    return {
      value: new TextDecoder("utf-8", { fatal: true }).decode(plain),
      usedPreviousKey: keys.previous !== undefined && material.id === keys.previous.id,
    };
  } catch {
    throw createCapcliError("E_SCHEMA_DRIFT", "vault secret decryption failed (tampered, swapped, or wrong key)", "engine");
  }
}
