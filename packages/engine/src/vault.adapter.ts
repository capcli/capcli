import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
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

export function listVaultEnvKeysAdapter(prefix: string): readonly string[] {
  return Object.keys(process.env).filter((name) => name.startsWith(prefix));
}

export function vaultBackendFromEnvAdapter(): "env_or_host_store" | "aes256gcm" | null {
  const raw = process.env["CAPCLI_VAULT_BACKEND"];
  if (raw === undefined || raw.length === 0) return null;
  if (raw === "env_or_host_store" || raw === "aes256gcm") return raw;
  throw createCapcliError("E_CONTRACT_VIOLATION", `invalid CAPCLI_VAULT_BACKEND ${JSON.stringify(raw)}`, "caller");
}

export function fingerprintVaultFileAdapter(filePath: string, bytes: Uint8Array): VaultFileFingerprint {
  const stat = statSync(filePath, { bigint: true });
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

const decodeBase64Key = (raw: string, label: string): Uint8Array => {
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) {
    throw createCapcliError("E_MISSING_SECRET", `${label} must be base64-encoded 32 bytes`, "caller");
  }
  const bin = atob(trimmed);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  if (out.byteLength !== 32 || btoa(bin) !== trimmed) {
    throw createCapcliError("E_MISSING_SECRET", `${label} must be base64-encoded 32 bytes`, "caller");
  }
  return out;
};

const keyMaterial = (key: Uint8Array): VaultKeyMaterial => ({
  id: createHash("sha256").update(key).digest("hex").slice(0, KEY_ID_BYTES),
  key,
});

const readVaultKeyFile = (stateDir: string): Uint8Array | null => {
  const keyPath = `${stateDir}/private/keys/vault.key`;
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(keyPath);
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return null;
    throw err;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : stat.uid;
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.uid !== uid) {
    throw createCapcliError("E_MISSING_SECRET", "vault key file must be a regular 0600 file owned by the current user", "caller");
  }
  const bytes = new Uint8Array(readFileSync(keyPath));
  if (bytes.byteLength === 32) return bytes;
  return decodeBase64Key(new TextDecoder("utf-8", { fatal: true }).decode(bytes), "vault key file");
};

export function loadVaultKeysAdapter(stateDir: string): VaultKeys | null {
  const envKey = readVaultEnvAdapter("CAPCLI_VAULT_KEY");
  const currentBytes = envKey !== undefined ? decodeBase64Key(envKey, "CAPCLI_VAULT_KEY") : readVaultKeyFile(stateDir);
  if (currentBytes === null) return null;
  const previousRaw = readVaultEnvAdapter("CAPCLI_VAULT_KEY_PREVIOUS");
  const previous = previousRaw !== undefined ? keyMaterial(decodeBase64Key(previousRaw, "CAPCLI_VAULT_KEY_PREVIOUS")) : undefined;
  const current = keyMaterial(currentBytes);
  return { current, ...(previous !== undefined && previous.id !== current.id ? { previous } : {}) };
}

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

export function decryptVaultSecretAdapter(bytes: Uint8Array, relPath: string, keys: VaultKeys | null): string {
  if (keys === null)
    throw createCapcliError("E_MISSING_SECRET", "encrypted vault secret requires CAPCLI_VAULT_KEY or vault key file", "caller");
  if (bytes.byteLength < HEADER_BYTES || !isEncryptedVaultBytesAdapter(bytes)) {
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt encrypted vault secret", "engine");
  }
  const keyId = new TextDecoder("utf-8", { fatal: true }).decode(
    bytes.subarray(VAULT_MAGIC.byteLength, VAULT_MAGIC.byteLength + KEY_ID_BYTES),
  );
  const material = [keys.current, keys.previous].find((entry) => entry !== undefined && entry.id === keyId);
  if (material === undefined) throw createCapcliError("E_MISSING_SECRET", `vault key ${keyId} is not available`, "caller");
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
    return new TextDecoder("utf-8", { fatal: true }).decode(plain);
  } catch {
    throw createCapcliError("E_SCHEMA_DRIFT", "vault secret decryption failed (tampered, swapped, or wrong key)", "engine");
  }
}
