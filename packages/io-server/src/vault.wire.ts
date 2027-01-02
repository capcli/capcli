import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { type VaultBackend, type VaultRef, assertSafeRelativePath, decodeUtf8 } from "@capcli/protocol";
import { extractErrCode, isEnoent, isPortableRelativePathCore, normalizeVaultBackendCore, utf8Bytes } from "@capcli/protocol";
import { acquireExclusiveFileLock, aes256GcmDecrypt, aes256GcmEncrypt, assertPrivateKeyFileMode, decodeBase64 } from "@capcli/runtime";
import { encodeBase64, ensureDir, joinPath, lstat, parentDir, pathExists, randomBytes, readConfinedBytes } from "@capcli/runtime";
import { readEnvVar, readEnvVarStrict, readFileBytes, sha256Bytes, sha256Hex, walkDir, writeConfinedFile } from "@capcli/runtime";
import { writeNewFile, writeStderrJsonLog } from "@capcli/runtime";
import type { ResolvedVaultSecrets, SecretLeakForms, VaultCache, VaultFileFingerprint, VaultOptions } from "./driver.types.js";
import type { VaultSecretSource } from "./driver.types.js";
import { ioFail as fail } from "./io.core.js";
import { HEADER_BYTES, KEY_ID_BYTES, NONCE_BYTES, TAG_BYTES, VAULT_MAGIC, type VaultKeyMaterial, type VaultKeys } from "./vault.core.js";
import { buildLeakFormsCore, isEncryptedVaultBytesCore, primaryVaultEnvKeyCore, readVaultCacheCore } from "./vault.core.js";

export function buildSecretLeakFormsCore(secret: string): SecretLeakForms {
  return buildLeakFormsCore(secret, encodeBase64);
}

export function leakFormsOf(cache: Map<string, SecretLeakForms>, secret: string): SecretLeakForms {
  const key = sha256Hex(secret);
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const built = buildSecretLeakFormsCore(secret);
  cache.set(key, built);
  return built;
}

export function leakFormsListOf(cache: Map<string, SecretLeakForms>, secrets: readonly string[]): readonly SecretLeakForms[] {
  const out: SecretLeakForms[] = [];
  for (const secret of secrets) {
    const forms = leakFormsOf(cache, secret);
    if (!out.includes(forms)) out.push(forms);
  }
  return out;
}

export const decodeVaultKey = (raw: string, label: string): Uint8Array => {
  const trimmed = raw.trim();
  let out: Uint8Array | null = null;
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) && trimmed.length % 4 === 0) {
    try {
      out = decodeBase64(trimmed);
    } catch {
      out = null;
    }
  }
  if (out === null || out.byteLength !== 32 || encodeBase64(out) !== trimmed)
    throw fail(
      DiagCode.E_MISSING_SECRET,
      `${label} must be base64-encoded 32 bytes (44 base64 chars, optional trailing newline in a key file); hex and raw bytes are not accepted`,
    );
  return out;
};

const vaultKeyFilePath = (state_dir: string): string => `${state_dir}/private/keys/vault.key`;
const vaultRootOf = (state_dir: string): string => `${state_dir}/private/vault`;

export const readVaultKeyFile = (state_dir: string): Uint8Array | null => {
  const keyPath = vaultKeyFilePath(state_dir);
  if (!pathExists(keyPath)) return null;
  assertPrivateKeyFileMode(keyPath, "vault key file");
  let text = "";
  try {
    text = decodeUtf8(readFileBytes(keyPath, { noFollow: true, maxBytes: 4096 }));
  } catch {
    text = "";
  }
  return decodeVaultKey(text, "vault key file");
};

export function ensureVaultKeyFile(state_dir: string): string {
  const keyPath = vaultKeyFilePath(state_dir);
  if (pathExists(keyPath)) {
    assertPrivateKeyFileMode(keyPath, "vault key file");
    readVaultKeyFile(state_dir);
    return keyPath;
  }
  ensureDir(parentDir(keyPath), { mode: 0o700 });
  try {
    writeNewFile(keyPath, `${encodeBase64(randomBytes(32))}\n`, { mode: 0o600 });
  } catch (err) {
    if (extractErrCode(err) !== "EEXIST") throw err;
    assertPrivateKeyFileMode(keyPath, "vault key file");
    readVaultKeyFile(state_dir);
  }
  return keyPath;
}

export function listVaultFileRefs(state_dir: string): readonly string[] {
  const root = vaultRootOf(state_dir);
  if (!pathExists(root)) return [];
  const files: string[] = [];
  walkDir(root, (entry) => {
    if (entry.kind === "file") files.push(entry.relPath);
    return undefined;
  });
  return files.sort();
}

function vaultBackendFromEnv(): VaultBackend | null {
  const raw = readEnvVarStrict("CAPCLI_VAULT_BACKEND", "set it to aes256gcm or plaintext, or unset it");
  return raw === undefined ? null : normalizeVaultBackendCore(raw, "CAPCLI_VAULT_BACKEND");
}

function fingerprintVaultFile(filePath: string, bytes: Uint8Array): VaultFileFingerprint {
  const st = lstat(filePath);
  return { ino: st.ino, size: st.size, mtimeNs: String(st.mtimeNs), sha256: sha256Bytes(bytes) };
}

function logEnvSecretSourceOnce(cache: VaultCache, ref: string, backend: string): void {
  const key = `${ref}\0${backend}`;
  if (cache.envSourceLogged.has(key)) return;
  cache.envSourceLogged.add(key);
  writeStderrJsonLog("vault_secret_source", { vault_ref: ref, source: "env", backend });
}

const vaultKeyMaterial = (key: Uint8Array): VaultKeyMaterial => ({ id: sha256Bytes(key).slice(0, KEY_ID_BYTES), key });

function encryptVaultSecret(plaintext: string, relPath: string, keys: VaultKeys): Uint8Array {
  const nonce = randomBytes(NONCE_BYTES);
  const sealed = aes256GcmEncrypt(keys.current.key, nonce, utf8Bytes(plaintext), { aad: utf8Bytes(relPath), authTagLength: TAG_BYTES });
  const out = new Uint8Array(HEADER_BYTES + sealed.ciphertext.byteLength);
  out.set(VAULT_MAGIC, 0);
  out.set(utf8Bytes(keys.current.id), VAULT_MAGIC.byteLength);
  out.set(nonce, VAULT_MAGIC.byteLength + KEY_ID_BYTES);
  out.set(sealed.authTag, VAULT_MAGIC.byteLength + KEY_ID_BYTES + NONCE_BYTES);
  out.set(sealed.ciphertext, HEADER_BYTES);
  return out;
}

function decryptVaultSecret(
  bytes: Uint8Array,
  relPath: string,
  keys: VaultKeys | null,
): { readonly value: string; readonly usedPreviousKey: boolean } {
  if (keys === null)
    throw fail(DiagCode.E_MISSING_SECRET, "encrypted vault secret requires CAPCLI_VAULT_KEY or <state>/private/keys/vault.key");
  if (bytes.byteLength < HEADER_BYTES || !isEncryptedVaultBytesCore(bytes))
    throw fail(DiagCode.E_SCHEMA_DRIFT, "corrupt encrypted vault secret", "engine");
  let keyId: string;
  try {
    keyId = decodeUtf8(bytes.subarray(VAULT_MAGIC.byteLength, VAULT_MAGIC.byteLength + KEY_ID_BYTES));
  } catch {
    throw fail(DiagCode.E_SCHEMA_DRIFT, "corrupt encrypted vault secret", "engine");
  }
  const material = [keys.current, keys.previous].find((entry) => entry !== undefined && entry.id === keyId);
  if (material === undefined)
    throw fail(
      DiagCode.E_MISSING_SECRET,
      "vault secret was encrypted with a different vault key; set CAPCLI_VAULT_KEY to the original key, or set CAPCLI_VAULT_KEY to the new key plus CAPCLI_VAULT_KEY_PREVIOUS to the original key and run capcli permit secret-reload to re-encrypt",
    );
  const nonce = bytes.subarray(VAULT_MAGIC.byteLength + KEY_ID_BYTES, VAULT_MAGIC.byteLength + KEY_ID_BYTES + NONCE_BYTES);
  const tag = bytes.subarray(VAULT_MAGIC.byteLength + KEY_ID_BYTES + NONCE_BYTES, HEADER_BYTES);
  try {
    const plain = aes256GcmDecrypt(material.key, nonce, bytes.subarray(HEADER_BYTES), tag, { aad: utf8Bytes(relPath) });
    return { value: decodeUtf8(plain), usedPreviousKey: keys.previous !== undefined && material.id === keys.previous.id };
  } catch {
    throw fail(DiagCode.E_SCHEMA_DRIFT, "vault secret decryption failed (tampered, swapped, or wrong key)", "engine");
  }
}

const MAX_SECRET_BYTES = 65_536;
const MAX_VAULT_FILE_BYTES: number = MAX_SECRET_BYTES + 1_024;

const vaultRelPathOf = (ref: VaultRef): string => {
  const rel = assertSafeRelativePath(ref.replace(/^vault:\/\//, ""));
  if (!isPortableRelativePathCore(rel))
    throw fail(DiagCode.E_CONTRACT_VIOLATION, `vault ref path is not portable across filesystems: ${ref}`);
  return rel;
};

const resolveEnvSecret = (rel: string, ref: VaultRef): string | undefined => {
  const envKey = primaryVaultEnvKeyCore(rel);
  const raw = readEnvVar(envKey);
  if (raw !== undefined && raw.length === 0)
    throw fail(DiagCode.E_MISSING_SECRET, `${envKey} is set but empty for ${ref}; set it to the secret value or unset it`);
  return raw;
};

function loadVaultKeys(state_dir: string): VaultKeys | null {
  const envKey = readEnvVarStrict(
    "CAPCLI_VAULT_KEY",
    "set it to base64-encoded 32 bytes, point at <state>/private/keys/vault.key, or unset it",
  );
  const previousRaw = readEnvVarStrict(
    "CAPCLI_VAULT_KEY_PREVIOUS",
    "set it to the previous base64-encoded 32-byte key during rotation, or unset it",
  );
  const currentBytes = envKey !== undefined ? decodeVaultKey(envKey, "CAPCLI_VAULT_KEY") : readVaultKeyFile(state_dir);
  if (currentBytes === null) {
    if (previousRaw !== undefined)
      throw fail(
        DiagCode.E_MISSING_SECRET,
        "CAPCLI_VAULT_KEY_PREVIOUS is set without a current vault key; set CAPCLI_VAULT_KEY to the new key",
      );
    return null;
  }
  const previous = previousRaw !== undefined ? vaultKeyMaterial(decodeVaultKey(previousRaw, "CAPCLI_VAULT_KEY_PREVIOUS")) : undefined;
  const current = vaultKeyMaterial(currentBytes);
  return { current, ...(previous !== undefined && previous.id !== current.id ? { previous } : {}) };
}

const resolveVaultBackend = (opts: VaultOptions, keys: VaultKeys | null): VaultBackend => {
  const envBackend = vaultBackendFromEnv();
  const configured = opts.backend === undefined ? null : normalizeVaultBackendCore(opts.backend, "instance config vault.backend");
  if (configured !== null && envBackend !== null && configured !== envBackend)
    throw fail(
      DiagCode.E_CONTRACT_VIOLATION,
      `CAPCLI_VAULT_BACKEND=${envBackend} conflicts with instance config vault.backend=${configured}; align them or unset CAPCLI_VAULT_BACKEND`,
    );
  return configured ?? envBackend ?? (keys !== null ? "aes256gcm" : "plaintext");
};

const assertVaultBackendKeyReady = (backend: VaultBackend, keys: VaultKeys | null): void => {
  if (backend === "aes256gcm" && keys === null)
    throw fail(
      DiagCode.E_MISSING_SECRET,
      "vault backend aes256gcm requires a vault key: set CAPCLI_VAULT_KEY to base64-encoded 32 bytes or create <state>/private/keys/vault.key (base64-encoded 32 bytes; POSIX mode 0600 or stricter, Windows ACLs govern); plaintext storage is never used under aes256gcm",
    );
};

type VaultContext = { readonly keys: VaultKeys | null; readonly backend: VaultBackend };

const vaultContextOf = (state_dir: string, opts: VaultOptions): VaultContext => {
  const keys = loadVaultKeys(state_dir);
  const backend = resolveVaultBackend(opts, keys);
  assertVaultBackendKeyReady(backend, keys);
  return { keys, backend };
};

const aesContextOf = (state_dir: string, opts: VaultOptions): { readonly context: VaultContext; readonly aesKeys: VaultKeys | null } => {
  const context = vaultContextOf(state_dir, opts);
  return { context, aesKeys: context.backend === "aes256gcm" ? context.keys : null };
};

type VaultRefsArgs = readonly [vaultRefs: readonly VaultRef[], state_dir: string, opts: VaultOptions, cache: VaultCache];

const vaultCacheKeyOf = (state_dir: string, ref: VaultRef, backend: VaultBackend, keys: VaultKeys | null): string =>
  `${state_dir}\0${ref}\0${backend}\0${keys?.current.id ?? "nokey"}\0${keys?.previous?.id ?? ""}`;

type RewriteVaultSecretInput = {
  readonly state_dir: string;
  readonly rel: string;
  readonly value: string;
  readonly keys: VaultKeys;
  readonly cacheKey: string;
  readonly cache: VaultCache;
};

const rewriteEncryptedVaultSecret = (input: RewriteVaultSecretInput): string => {
  const { state_dir, rel, value, keys, cacheKey, cache } = input;
  const encrypted = encryptVaultSecret(value, rel, keys);
  writeConfinedFile(vaultRootOf(state_dir), rel, encrypted, { mode: 0o600, dirMode: 0o700 });
  cache.secrets.set(cacheKey, { value, fingerprint: fingerprintVaultFile(`${vaultRootOf(state_dir)}/${rel}`, encrypted) });
  leakFormsOf(cache.leakForms, value);
  return value;
};

type ResolveVaultFileSecretInput = {
  readonly state_dir: string;
  readonly ref: VaultRef;
  readonly rel: string;
  readonly backend: VaultBackend;
  readonly keys: VaultKeys | null;
  readonly cache: VaultCache;
};

const readVaultFileBytesOrNull = (state_dir: string, rel: string): Uint8Array | null => {
  try {
    return readConfinedBytes(vaultRootOf(state_dir), rel, MAX_VAULT_FILE_BYTES);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
};

const resolveVaultFileSecret = (input: ResolveVaultFileSecretInput): string => {
  const { state_dir, ref, rel, backend, keys, cache } = input;
  assertVaultBackendKeyReady(backend, keys);
  const bytes = readVaultFileBytesOrNull(state_dir, rel);
  if (bytes === null)
    throw fail(
      DiagCode.E_MISSING_SECRET,
      `missing vault secret ${ref}; provision it with: capcli permit secret-set ${ref} < secret_file, or set ${primaryVaultEnvKeyCore(rel)}`,
    );
  const cacheKey = vaultCacheKeyOf(state_dir, ref, backend, keys);
  const fingerprint = fingerprintVaultFile(`${vaultRootOf(state_dir)}/${rel}`, bytes);
  const cached = readVaultCacheCore(cache, cacheKey, fingerprint);
  if (cached !== null) {
    leakFormsOf(cache.leakForms, cached);
    return cached;
  }
  if (isEncryptedVaultBytesCore(bytes)) {
    const decrypted = decryptVaultSecret(bytes, rel, keys);
    if (decrypted.value.length === 0) throw fail(DiagCode.E_MISSING_SECRET, `missing vault secret ${ref}`);
    if (decrypted.usedPreviousKey && keys !== null)
      return rewriteEncryptedVaultSecret({ state_dir, rel, value: decrypted.value, keys, cacheKey, cache });
    cache.secrets.set(cacheKey, { value: decrypted.value, fingerprint });
    leakFormsOf(cache.leakForms, decrypted.value);
    return decrypted.value;
  }
  if (backend === "aes256gcm")
    throw fail(
      DiagCode.E_SCHEMA_DRIFT,
      `plaintext vault secret ${ref} found under aes256gcm backend; refusing plaintext substitution. Re-provision it with capcli permit secret-set under the aes256gcm backend, or set vault.backend to plaintext`,
      "engine",
    );
  let value: string;
  try {
    value = decodeUtf8(bytes).replace(/\r?\n$/, "");
  } catch {
    throw fail(DiagCode.E_SCHEMA_DRIFT, `vault secret ${ref} is not valid UTF-8 plaintext or encrypted vault data`, "engine");
  }
  if (value.length === 0) throw fail(DiagCode.E_MISSING_SECRET, `missing vault secret ${ref}`);
  cache.secrets.set(cacheKey, { value, fingerprint });
  leakFormsOf(cache.leakForms, value);
  return value;
};

const assertNoEnvVaultFileCollision = (state_dir: string, ref: VaultRef, rel: string): void => {
  if (readVaultFileBytesOrNull(state_dir, rel) === null) return;
  throw fail(
    DiagCode.E_CONTRACT_VIOLATION,
    `${primaryVaultEnvKeyCore(rel)} collides with existing vault_file for ${ref}; unset the env secret or remove the vault file, never shadow one with the other`,
  );
};

export function resolveVaultSecretsWithSources(...args: VaultRefsArgs): ResolvedVaultSecrets {
  const [vaultRefs, state_dir, opts, cache] = args;
  const rels = vaultRefs.map((ref) => vaultRelPathOf(ref));
  const { keys, backend } = vaultContextOf(state_dir, opts);
  const values: Record<string, string> = {};
  const sources: Record<string, VaultSecretSource> = {};
  vaultRefs.forEach((ref, i) => {
    const rel = rels[i] ?? vaultRelPathOf(ref);
    const envValue = resolveEnvSecret(rel, ref);
    if (envValue !== undefined) {
      assertNoEnvVaultFileCollision(state_dir, ref, rel);
      values[ref] = envValue;
      sources[ref] = "env";
      leakFormsOf(cache.leakForms, envValue);
      logEnvSecretSourceOnce(cache, ref, backend);
      return;
    }
    values[ref] = resolveVaultFileSecret({ state_dir, ref, rel, backend, keys, cache });
    sources[ref] = "vault_file";
  });
  return { values, sources };
}

export function resolveVaultSecrets(...args: VaultRefsArgs): Readonly<Record<string, string>> {
  return resolveVaultSecretsWithSources(...args).values;
}

function assertVaultKeyMatchesExisting(state_dir: string, keys: VaultKeys): void {
  for (const rel of listVaultFileRefs(state_dir)) {
    const bytes = readVaultFileBytesOrNull(state_dir, rel);
    if (bytes === null || !isEncryptedVaultBytesCore(bytes)) continue;
    try {
      decryptVaultSecret(bytes, rel, keys);
    } catch (err) {
      if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_MISSING_SECRET)
        throw fail(
          DiagCode.E_MISSING_SECRET,
          `vault key does not match existing encrypted vault secret vault://${rel}; refusing secret-set with a different key. Set CAPCLI_VAULT_KEY to the original key, or set CAPCLI_VAULT_KEY to the new key plus CAPCLI_VAULT_KEY_PREVIOUS to the original key and run capcli permit secret-reload to re-encrypt first`,
        );
      throw err;
    }
  }
}

export function writeVaultSecret(state_dir: string, vaultRef: VaultRef, secretValue: string, opts: VaultOptions, cache: VaultCache): void {
  const lock = acquireExclusiveFileLock(joinPath(state_dir, "private", "vault-write.lock"));
  try {
    if (secretValue.length === 0) throw fail(DiagCode.E_CONTRACT_VIOLATION, `empty secret for ${vaultRef}`);
    if (utf8Bytes(secretValue).byteLength > MAX_SECRET_BYTES)
      throw fail(DiagCode.E_EGRESS_OVERFLOW, `vault secret ${vaultRef} exceeds ${MAX_SECRET_BYTES} bytes`);
    const rel = vaultRelPathOf(vaultRef);
    if (resolveEnvSecret(rel, vaultRef) !== undefined)
      throw fail(
        DiagCode.E_CONTRACT_VIOLATION,
        `${primaryVaultEnvKeyCore(rel)} is set for ${vaultRef}; unset the env secret before writing a vault_file for the same ref`,
      );
    const { context, aesKeys } = aesContextOf(state_dir, opts);
    if (aesKeys !== null) assertVaultKeyMatchesExisting(state_dir, aesKeys);
    const bytes = aesKeys !== null ? encryptVaultSecret(secretValue, rel, aesKeys) : utf8Bytes(secretValue);
    writeConfinedFile(vaultRootOf(state_dir), rel, bytes, { mode: 0o600, dirMode: 0o700 });
    cache.secrets.delete(vaultCacheKeyOf(state_dir, vaultRef, context.backend, context.keys));
    cache.leakForms.clear();
  } finally {
    lock.release();
  }
}

export function assertVaultBackendReady(state_dir: string, backend?: VaultBackend): VaultBackend {
  return vaultContextOf(state_dir, { backend }).backend;
}

export function reloadVaultCache(...args: VaultRefsArgs): {
  readonly reloadedCount: number;
  readonly envSourcedRefs: readonly string[];
  readonly backend: VaultBackend;
} {
  const [vaultRefs, state_dir, opts, cache] = args;
  cache.secrets.clear();
  cache.leakForms.clear();
  const { context, aesKeys } = aesContextOf(state_dir, opts);
  if (aesKeys !== null)
    for (const rel of listVaultFileRefs(state_dir))
      resolveVaultFileSecret({ state_dir, ref: `vault://${rel}`, rel, backend: context.backend, keys: aesKeys, cache });
  const resolved = resolveVaultSecretsWithSources(vaultRefs, state_dir, opts, cache);
  return {
    reloadedCount: vaultRefs.length,
    envSourcedRefs: vaultRefs.filter((ref) => resolved.sources[ref] === "env"),
    backend: context.backend,
  };
}

export function rotateVaultSecrets(
  vaultRefs: readonly VaultRef[] | null,
  state_dir: string,
  opts: VaultOptions,
  cache: VaultCache,
): { readonly rotatedCount: number; readonly backend: VaultBackend } {
  const { context, aesKeys: keys } = aesContextOf(state_dir, opts);
  const { backend } = context;
  if (keys === null) return { rotatedCount: 0, backend };
  const refs = vaultRefs ?? listVaultFileRefs(state_dir).map((rel): VaultRef => `vault://${rel}`);
  let rotatedCount = 0;
  for (const ref of refs) {
    const rel = vaultRelPathOf(ref);
    const bytes = readVaultFileBytesOrNull(state_dir, rel);
    if (bytes === null) continue;
    if (!isEncryptedVaultBytesCore(bytes)) {
      resolveVaultFileSecret({ state_dir, ref, rel, backend, keys, cache });
      continue;
    }
    const decrypted = decryptVaultSecret(bytes, rel, keys);
    if (decrypted.usedPreviousKey) {
      rewriteEncryptedVaultSecret({
        state_dir,
        rel,
        value: decrypted.value,
        keys,
        cacheKey: vaultCacheKeyOf(state_dir, ref, backend, keys),
        cache,
      });
      rotatedCount += 1;
    }
  }
  return { rotatedCount, backend };
}

export function resolveAllVaultLeakForms(
  state_dir: string,
  extraRefs: readonly VaultRef[],
  opts: VaultOptions,
  cache: VaultCache,
): readonly SecretLeakForms[] {
  const { keys, backend } = vaultContextOf(state_dir, opts);
  const fileRels = listVaultFileRefs(state_dir);
  const bundles: SecretLeakForms[] = [];
  const push = (value: string | undefined): void => {
    if (value === undefined || value.length === 0) return;
    const forms = leakFormsOf(cache.leakForms, value);
    if (!bundles.includes(forms)) bundles.push(forms);
  };
  for (const rel of fileRels) {
    const envValue = resolveEnvSecret(rel, `vault://${rel}`);
    if (envValue !== undefined) assertNoEnvVaultFileCollision(state_dir, `vault://${rel}`, rel);
    push(envValue);
    push(resolveVaultFileSecret({ state_dir, ref: `vault://${rel}`, rel, backend, keys, cache }));
  }
  const fileRefSet = new Set<string>(fileRels.map((rel) => `vault://${rel}`));
  for (const ref of extraRefs) {
    if (fileRefSet.has(ref)) continue;
    try {
      push(resolveVaultSecrets([ref], state_dir, opts, cache)[ref]);
    } catch (err) {
      if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_MISSING_SECRET) continue;
      throw err;
    }
  }
  return bundles;
}
