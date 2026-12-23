import { DiagCode, createCapcliError, decodeUtf8, utf8Bytes } from "@capcli/protocol";
import { createCipheriv, createDecipheriv, createHash, lstatSync, randomBytes, readEnvVarStrict, sha256Bytes } from "@capcli/runtime";
import type { VaultCache } from "./vault-policy.core.js";
import {
  HEADER_BYTES,
  KEY_ID_BYTES,
  NONCE_BYTES,
  type NormalizedVaultBackend,
  TAG_BYTES,
  VAULT_MAGIC,
  type VaultFileFingerprint,
  type VaultKeyMaterial,
  type VaultKeys,
  isEncryptedVaultBytesCore,
  normalizeVaultBackendCore,
} from "./vault-policy.core.js";

export function readVaultEnvAdapter(envKey: string): string | undefined {
  const val = process.env[envKey];
  return val !== undefined && val.length > 0 ? val : undefined;
}

export function readVaultEnvRawAdapter(envKey: string): string | undefined {
  return process.env[envKey];
}

export function listVaultEnvKeysAdapter(prefix: string): readonly string[] {
  return Object.keys(process.env).filter((name) => name.startsWith(prefix));
}

export function vaultBackendFromEnvAdapter(): NormalizedVaultBackend | null {
  const raw = readEnvVarStrict("CAPCLI_VAULT_BACKEND", "set it to aes256gcm or plaintext, or unset it");
  return raw === undefined ? null : normalizeVaultBackendCore(raw, "CAPCLI_VAULT_BACKEND");
}

export function fingerprintVaultFileAdapter(filePath: string, bytes: Uint8Array): VaultFileFingerprint {
  const stat = lstatSync(filePath, { bigint: true });
  return {
    ino: Number(stat.ino),
    size: Number(stat.size),
    mtimeNs: String(stat.mtimeNs),
    sha256: sha256Bytes(bytes),
  };
}

export function logEnvSecretSourceOnceAdapter(cache: VaultCache, ref: string, backend: string): void {
  const key = `${ref}\0${backend}`;
  if (cache.envSourceLogged.has(key)) return;
  cache.envSourceLogged.add(key);
  process.stderr.write(`${JSON.stringify({ event: "vault_secret_source", vault_ref: ref, source: "env", backend })}\n`);
}

export const vaultKeyMaterialAdapter = (key: Uint8Array): VaultKeyMaterial => ({
  id: createHash("sha256").update(key).digest("hex").slice(0, KEY_ID_BYTES),
  key,
});

export function encryptVaultSecretAdapter(plaintext: string, relPath: string, keys: VaultKeys): Uint8Array {
  const nonce = new Uint8Array(randomBytes(NONCE_BYTES));
  const cipher = createCipheriv("aes-256-gcm", keys.current.key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(utf8Bytes(relPath));
  const cipherParts = [new Uint8Array(cipher.update(plaintext, "utf8")), new Uint8Array(cipher.final())];
  const ciphertext = new Uint8Array(cipherParts.reduce((sum, part) => sum + part.byteLength, 0));
  ciphertext.set(cipherParts[0] ?? new Uint8Array(), 0);
  ciphertext.set(cipherParts[1] ?? new Uint8Array(), cipherParts[0]?.byteLength ?? 0);
  const tag = new Uint8Array(cipher.getAuthTag());
  const out = new Uint8Array(HEADER_BYTES + ciphertext.byteLength);
  out.set(VAULT_MAGIC, 0);
  out.set(utf8Bytes(keys.current.id), VAULT_MAGIC.byteLength);
  out.set(nonce, VAULT_MAGIC.byteLength + KEY_ID_BYTES);
  out.set(tag, VAULT_MAGIC.byteLength + KEY_ID_BYTES + NONCE_BYTES);
  out.set(ciphertext, HEADER_BYTES);
  return out;
}

interface DecryptedVaultSecret {
  readonly value: string;
  readonly usedPreviousKey: boolean;
}

export function decryptVaultSecretAdapter(bytes: Uint8Array, relPath: string, keys: VaultKeys | null): DecryptedVaultSecret {
  if (keys === null) {
    throw createCapcliError({
      code: DiagCode.E_MISSING_SECRET,
      remedy: "encrypted vault secret requires CAPCLI_VAULT_KEY or <state>/private/keys/vault.key",
      culprit: "caller",
    });
  }
  if (bytes.byteLength < HEADER_BYTES || !isEncryptedVaultBytesCore(bytes)) {
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt encrypted vault secret", culprit: "engine" });
  }
  let keyId: string;
  try {
    keyId = decodeUtf8(bytes.subarray(VAULT_MAGIC.byteLength, VAULT_MAGIC.byteLength + KEY_ID_BYTES));
  } catch {
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt encrypted vault secret", culprit: "engine" });
  }
  const material = [keys.current, keys.previous].find((entry) => entry !== undefined && entry.id === keyId);
  if (material === undefined) {
    throw createCapcliError({
      code: DiagCode.E_MISSING_SECRET,
      remedy:
        "vault secret was encrypted with a different vault key; set CAPCLI_VAULT_KEY to the original key, or set CAPCLI_VAULT_KEY to the new key plus CAPCLI_VAULT_KEY_PREVIOUS to the original key and run capcli permit secret-reload to re-encrypt",
      culprit: "caller",
    });
  }
  const nonce = bytes.subarray(VAULT_MAGIC.byteLength + KEY_ID_BYTES, VAULT_MAGIC.byteLength + KEY_ID_BYTES + NONCE_BYTES);
  const tag = bytes.subarray(VAULT_MAGIC.byteLength + KEY_ID_BYTES + NONCE_BYTES, HEADER_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", material.key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(utf8Bytes(relPath));
    decipher.setAuthTag(tag);
    const plainParts = [new Uint8Array(decipher.update(bytes.subarray(HEADER_BYTES))), new Uint8Array(decipher.final())];
    const plain = new Uint8Array(plainParts.reduce((sum, part) => sum + part.byteLength, 0));
    plain.set(plainParts[0] ?? new Uint8Array(), 0);
    plain.set(plainParts[1] ?? new Uint8Array(), plainParts[0]?.byteLength ?? 0);
    return {
      value: decodeUtf8(plain),
      usedPreviousKey: keys.previous !== undefined && material.id === keys.previous.id,
    };
  } catch {
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: "vault secret decryption failed (tampered, swapped, or wrong key)",
      culprit: "engine",
    });
  }
}
