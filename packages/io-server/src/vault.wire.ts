import {
  CapcliDomainError,
  DiagCode,
  type VaultBackend,
  type VaultRef,
  assertSafeRelativePath,
  createCapcliError,
  decodeUtf8,
  isEnoent,
  isPortableRelativePathCore,
  normalizeVaultBackendCore,
  sha256HexPure,
  utf8Bytes,
} from "@capcli/protocol";
import {
  acquireExclusiveFileLock,
  aes256GcmDecrypt,
  aes256GcmEncrypt,
  joinPath,
  lstat,
  randomBytes,
  readConfinedBytes,
  readEnvVar,
  readEnvVarStrict,
  sha256Bytes,
  writeAtomicBytes,
  writeStderrJsonLog,
} from "@capcli/runtime";
import type {
  ResolvedVaultSecrets,
  SecretLeakForms,
  VaultCache,
  VaultFileFingerprint,
  VaultOptions,
  VaultSecretSource,
} from "./driver.types.js";
import { buildSecretLeakFormsCore } from "./secret-leak.core.js";
import { decodeVaultKey, listVaultFileRefs, readVaultKeyFile } from "./vault-files.wire.js";
import {
  HEADER_BYTES,
  KEY_ID_BYTES,
  NONCE_BYTES,
  TAG_BYTES,
  VAULT_MAGIC,
  type VaultKeyMaterial,
  type VaultKeys,
  isEncryptedVaultBytesCore,
  primaryVaultEnvKeyCore,
  readVaultCacheCore,
} from "./vault-policy.core.js";

export function leakFormsOf(cache: Map<string, SecretLeakForms>, secret: string): SecretLeakForms {
  const key = sha256HexPure(secret);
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

function vaultBackendFromEnv(): VaultBackend | null {
  const raw = readEnvVarStrict("CAPCLI_VAULT_BACKEND", "set it to aes256gcm or plaintext, or unset it");
  return raw === undefined ? null : normalizeVaultBackendCore(raw, "CAPCLI_VAULT_BACKEND");
}

function fingerprintVaultFile(filePath: string, bytes: Uint8Array): VaultFileFingerprint {
  const st = lstat(filePath);
  return {
    ino: st.ino,
    size: st.size,
    mtimeNs: String(st.mtimeNs),
    sha256: sha256Bytes(bytes),
  };
}

function logEnvSecretSourceOnce(cache: VaultCache, ref: string, backend: string): void {
  const key = `${ref}\0${backend}`;
  if (cache.envSourceLogged.has(key)) return;
  cache.envSourceLogged.add(key);
  writeStderrJsonLog("vault_secret_source", { vault_ref: ref, source: "env", backend });
}

const vaultKeyMaterial = (key: Uint8Array): VaultKeyMaterial => ({
  id: sha256Bytes(key).slice(0, KEY_ID_BYTES),
  key,
});

function encryptVaultSecret(plaintext: string, relPath: string, keys: VaultKeys): Uint8Array {
  const nonce = randomBytes(NONCE_BYTES);
  const sealed = aes256GcmEncrypt(keys.current.key, nonce, utf8Bytes(plaintext), {
    aad: utf8Bytes(relPath),
    authTagLength: TAG_BYTES,
  });
  const out = new Uint8Array(HEADER_BYTES + sealed.ciphertext.byteLength);
  out.set(VAULT_MAGIC, 0);
  out.set(utf8Bytes(keys.current.id), VAULT_MAGIC.byteLength);
  out.set(nonce, VAULT_MAGIC.byteLength + KEY_ID_BYTES);
  out.set(sealed.authTag, VAULT_MAGIC.byteLength + KEY_ID_BYTES + NONCE_BYTES);
  out.set(sealed.ciphertext, HEADER_BYTES);
  return out;
}

interface DecryptedVaultSecret {
  readonly value: string;
  readonly usedPreviousKey: boolean;
}

function decryptVaultSecret(bytes: Uint8Array, relPath: string, keys: VaultKeys | null): DecryptedVaultSecret {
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
    const plain = aes256GcmDecrypt(material.key, nonce, bytes.subarray(HEADER_BYTES), tag, { aad: utf8Bytes(relPath) });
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

const MAX_SECRET_BYTES = 65_536;
const MAX_VAULT_FILE_BYTES: number = MAX_SECRET_BYTES + 1_024;

const vaultRelPathOf = (ref: VaultRef): string => {
  const rel = assertSafeRelativePath(ref.replace(/^vault:\/\//, ""));
  if (!isPortableRelativePathCore(rel)) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `vault ref path is not portable across filesystems: ${ref}`,
      culprit: "caller",
    });
  }
  return rel;
};
const vaultRootOf = (stateDir: string): string => `${stateDir}/private/vault`;
const resolveEnvSecret = (rel: string, ref: VaultRef): string | undefined => {
  const envKey = primaryVaultEnvKeyCore(rel);
  const raw = readEnvVar(envKey);
  if (raw !== undefined && raw.length === 0) {
    throw createCapcliError({
      code: DiagCode.E_MISSING_SECRET,
      remedy: `${envKey} is set but empty for ${ref}; set it to the secret value or unset it`,
      culprit: "caller",
    });
  }
  return raw;
};

function loadVaultKeys(stateDir: string): VaultKeys | null {
  const envKey = readEnvVarStrict(
    "CAPCLI_VAULT_KEY",
    "set it to base64-encoded 32 bytes, point at <state>/private/keys/vault.key, or unset it",
  );
  const previousRaw = readEnvVarStrict(
    "CAPCLI_VAULT_KEY_PREVIOUS",
    "set it to the previous base64-encoded 32-byte key during rotation, or unset it",
  );
  const currentBytes = envKey !== undefined ? decodeVaultKey(envKey, "CAPCLI_VAULT_KEY") : readVaultKeyFile(stateDir);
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
  const previous = previousRaw !== undefined ? vaultKeyMaterial(decodeVaultKey(previousRaw, "CAPCLI_VAULT_KEY_PREVIOUS")) : undefined;
  const current = vaultKeyMaterial(currentBytes);
  return { current, ...(previous !== undefined && previous.id !== current.id ? { previous } : {}) };
}

const resolveVaultBackend = (opts: VaultOptions, keys: VaultKeys | null): VaultBackend => {
  const envBackend = vaultBackendFromEnv();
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

const assertVaultBackendKeyReady = (backend: VaultBackend, keys: VaultKeys | null): void => {
  if (backend === "aes256gcm" && keys === null) {
    throw createCapcliError({
      code: DiagCode.E_MISSING_SECRET,
      remedy:
        "vault backend aes256gcm requires a vault key: set CAPCLI_VAULT_KEY to base64-encoded 32 bytes or create <state>/private/keys/vault.key (base64-encoded 32 bytes; POSIX mode 0600 or stricter, Windows ACLs govern); plaintext storage is never used under aes256gcm",
      culprit: "caller",
    });
  }
};

interface VaultContext {
  readonly keys: VaultKeys | null;
  readonly backend: VaultBackend;
}

const vaultContextOf = (stateDir: string, opts: VaultOptions): VaultContext => {
  const keys = loadVaultKeys(stateDir);
  const backend = resolveVaultBackend(opts, keys);
  assertVaultBackendKeyReady(backend, keys);
  return { keys, backend };
};

type VaultRefsArgs = readonly [vaultRefs: readonly VaultRef[], stateDir: string, opts: VaultOptions, cache: VaultCache];

const vaultCacheKeyOf = (stateDir: string, ref: VaultRef, backend: VaultBackend, keys: VaultKeys | null): string =>
  `${stateDir}\0${ref}\0${backend}\0${keys?.current.id ?? "nokey"}\0${keys?.previous?.id ?? ""}`;

interface RewriteVaultSecretInput {
  readonly stateDir: string;
  readonly rel: string;
  readonly value: string;
  readonly keys: VaultKeys;
  readonly cacheKey: string;
  readonly cache: VaultCache;
}

const rewriteEncryptedVaultSecret = (input: RewriteVaultSecretInput): string => {
  const { stateDir, rel, value, keys, cacheKey, cache } = input;
  const encrypted = encryptVaultSecret(value, rel, keys);
  const filePath = `${vaultRootOf(stateDir)}/${rel}`;
  writeAtomicBytes(filePath, encrypted, { mode: 0o600 });
  cache.secrets.set(cacheKey, { value, fingerprint: fingerprintVaultFile(filePath, encrypted) });
  leakFormsOf(cache.leakForms, value);
  return value;
};

interface ResolveVaultFileSecretInput {
  readonly stateDir: string;
  readonly ref: VaultRef;
  readonly rel: string;
  readonly backend: VaultBackend;
  readonly keys: VaultKeys | null;
  readonly cache: VaultCache;
}

const resolveVaultFileSecret = (input: ResolveVaultFileSecretInput): string => {
  const { stateDir, ref, rel, backend, keys, cache } = input;
  assertVaultBackendKeyReady(backend, keys);
  const filePath = `${vaultRootOf(stateDir)}/${rel}`;
  let bytes: Uint8Array;
  try {
    bytes = readConfinedBytes(vaultRootOf(stateDir), rel, MAX_VAULT_FILE_BYTES);
  } catch (err) {
    if (isEnoent(err)) {
      throw createCapcliError({
        code: DiagCode.E_MISSING_SECRET,
        remedy: `missing vault secret ${ref}; provision it with: capcli permit secret-set ${ref} < secret_file, or set ${primaryVaultEnvKeyCore(rel)}`,
        culprit: "caller",
      });
    }
    throw err;
  }
  const cacheKey = vaultCacheKeyOf(stateDir, ref, backend, keys);
  const fingerprint = fingerprintVaultFile(filePath, bytes);
  const cached = readVaultCacheCore(cache, cacheKey, fingerprint);
  if (cached !== null) {
    leakFormsOf(cache.leakForms, cached);
    return cached;
  }
  if (isEncryptedVaultBytesCore(bytes)) {
    const decrypted = decryptVaultSecret(bytes, rel, keys);
    if (decrypted.value.length === 0)
      throw createCapcliError({ code: DiagCode.E_MISSING_SECRET, remedy: `missing vault secret ${ref}`, culprit: "caller" });
    if (decrypted.usedPreviousKey && keys !== null)
      return rewriteEncryptedVaultSecret({ stateDir, rel, value: decrypted.value, keys, cacheKey, cache });
    cache.secrets.set(cacheKey, { value: decrypted.value, fingerprint });
    leakFormsOf(cache.leakForms, decrypted.value);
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
  leakFormsOf(cache.leakForms, value);
  return value;
};

const readVaultFileBytesOrNull = (stateDir: string, rel: string): Uint8Array | null => {
  try {
    return readConfinedBytes(vaultRootOf(stateDir), rel, MAX_VAULT_FILE_BYTES);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
};

const assertNoEnvVaultFileCollision = (stateDir: string, ref: VaultRef, rel: string): void => {
  if (readVaultFileBytesOrNull(stateDir, rel) === null) return;
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `${primaryVaultEnvKeyCore(rel)} collides with existing vault_file for ${ref}; unset the env secret or remove the vault file, never shadow one with the other`,
    culprit: "caller",
  });
};

export function resolveVaultSecretsWithSources(...args: VaultRefsArgs): ResolvedVaultSecrets {
  const [vaultRefs, stateDir, opts, cache] = args;
  const rels = vaultRefs.map((ref) => vaultRelPathOf(ref));
  const { keys, backend } = vaultContextOf(stateDir, opts);
  const values: Record<string, string> = {};
  const sources: Record<string, VaultSecretSource> = {};
  vaultRefs.forEach((ref, i) => {
    const rel = rels[i] ?? vaultRelPathOf(ref);
    const envValue = resolveEnvSecret(rel, ref);
    if (envValue !== undefined) {
      assertNoEnvVaultFileCollision(stateDir, ref, rel);
      values[ref] = envValue;
      sources[ref] = "env";
      leakFormsOf(cache.leakForms, envValue);
      logEnvSecretSourceOnce(cache, ref, backend);
      return;
    }
    values[ref] = resolveVaultFileSecret({ stateDir, ref, rel, backend, keys, cache });
    sources[ref] = "vault_file";
  });
  return { values, sources };
}

export function resolveVaultSecrets(...args: VaultRefsArgs): Readonly<Record<string, string>> {
  return resolveVaultSecretsWithSources(...args).values;
}

function assertVaultKeyMatchesExisting(stateDir: string, keys: NonNullable<ReturnType<typeof loadVaultKeys>>): void {
  for (const rel of listVaultFileRefs(stateDir)) {
    const bytes = readVaultFileBytesOrNull(stateDir, rel);
    if (bytes === null) continue;
    if (!isEncryptedVaultBytesCore(bytes)) continue;
    try {
      decryptVaultSecret(bytes, rel, keys);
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

export function writeVaultSecret(stateDir: string, vaultRef: VaultRef, secretValue: string, opts: VaultOptions, cache: VaultCache): void {
  const lock = acquireExclusiveFileLock(joinPath(stateDir, "private", "vault-write.lock"));
  try {
    writeVaultSecretLocked(stateDir, vaultRef, secretValue, opts, cache);
  } finally {
    lock.release();
  }
}

function writeVaultSecretLocked(stateDir: string, vaultRef: VaultRef, secretValue: string, opts: VaultOptions, cache: VaultCache): void {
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
  if (resolveEnvSecret(rel, vaultRef) !== undefined) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `${primaryVaultEnvKeyCore(rel)} is set for ${vaultRef}; unset the env secret before writing a vault_file for the same ref`,
      culprit: "caller",
    });
  }
  const { keys, backend } = vaultContextOf(stateDir, opts);
  if (backend === "aes256gcm" && keys !== null) assertVaultKeyMatchesExisting(stateDir, keys);
  const bytes = backend === "aes256gcm" && keys !== null ? encryptVaultSecret(secretValue, rel, keys) : utf8Bytes(secretValue);
  writeAtomicBytes(`${vaultRootOf(stateDir)}/${rel}`, bytes, { mode: 0o600 });
  cache.secrets.delete(vaultCacheKeyOf(stateDir, vaultRef, backend, keys));
  cache.leakForms.clear();
}

export function assertVaultBackendReady(stateDir: string, backend?: VaultBackend): VaultBackend {
  return vaultContextOf(stateDir, { backend }).backend;
}

interface ReloadVaultResult {
  readonly reloadedCount: number;
  readonly envSourcedRefs: readonly string[];
  readonly backend: VaultBackend;
}

export function reloadVaultCache(...args: VaultRefsArgs): ReloadVaultResult {
  const [vaultRefs, stateDir, opts, cache] = args;
  cache.secrets.clear();
  cache.leakForms.clear();
  const { keys, backend } = vaultContextOf(stateDir, opts);
  if (backend === "aes256gcm" && keys !== null) {
    for (const rel of listVaultFileRefs(stateDir)) {
      resolveVaultFileSecret({ stateDir, ref: `vault://${rel}`, rel, backend, keys, cache });
    }
  }
  const resolved = resolveVaultSecretsWithSources(vaultRefs, stateDir, opts, cache);
  return {
    reloadedCount: vaultRefs.length,
    envSourcedRefs: vaultRefs.filter((ref) => resolved.sources[ref] === "env"),
    backend,
  };
}

export function rotateVaultSecrets(
  vaultRefs: readonly VaultRef[] | null,
  stateDir: string,
  opts: VaultOptions,
  cache: VaultCache,
): { readonly rotatedCount: number; readonly backend: VaultBackend } {
  const { keys, backend } = vaultContextOf(stateDir, opts);
  if (backend !== "aes256gcm" || keys === null) return { rotatedCount: 0, backend };
  const refs = vaultRefs ?? listVaultFileRefs(stateDir).map((rel): VaultRef => `vault://${rel}`);
  let rotatedCount = 0;
  for (const ref of refs) {
    const rel = vaultRelPathOf(ref);
    const bytes = readVaultFileBytesOrNull(stateDir, rel);
    if (bytes === null) continue;
    if (!isEncryptedVaultBytesCore(bytes)) {
      resolveVaultFileSecret({ stateDir, ref, rel, backend, keys, cache });
      continue;
    }
    const decrypted = decryptVaultSecret(bytes, rel, keys);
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

export function resolveAllVaultLeakForms(
  stateDir: string,
  extraRefs: readonly VaultRef[],
  opts: VaultOptions,
  cache: VaultCache,
): readonly SecretLeakForms[] {
  const { keys, backend } = vaultContextOf(stateDir, opts);
  const fileRels = listVaultFileRefs(stateDir);
  const bundles: SecretLeakForms[] = [];
  const push = (value: string | undefined): void => {
    if (value === undefined || value.length === 0) return;
    const forms = leakFormsOf(cache.leakForms, value);
    if (!bundles.includes(forms)) bundles.push(forms);
  };
  for (const rel of fileRels) {
    const envValue = resolveEnvSecret(rel, `vault://${rel}`);
    if (envValue !== undefined) assertNoEnvVaultFileCollision(stateDir, `vault://${rel}`, rel);
    push(envValue);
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
  return bundles;
}
