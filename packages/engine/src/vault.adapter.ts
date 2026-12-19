import { statSync } from "node:fs";
import { resolve } from "node:path";
import { type VaultRef, assertSafeRelativePath, createCapcliError } from "@capcli/protocol";
import { readConfinedBytesAdapter, writeFileAtomicAdapter } from "./fs-safe.adapter";
import { nowMsAdapter } from "./runtime.adapter";

const VAULT_TTL_MS = 30_000;
const MAX_SECRET_BYTES = 65_536;

const vaultRelPath = (ref: VaultRef): string => assertSafeRelativePath(ref.replace(/^vault:\/\//, ""));
const vaultEnvKey = (rel: string): string => `CAPCLI_SECRET_${rel.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;

interface CachedSecret {
  readonly value: string;
  readonly mtimeMs: number;
  readonly cachedAtMs: number;
}

const CACHE = new Map<string, CachedSecret>();

export function clearVaultCacheAdapter(): void {
  CACHE.clear();
}

const statVaultFile = (file: string): number => {
  const st = statSync(file);
  return st.mtimeMs;
};

const readVaultFile = (stateDir: string, rel: string): string => {
  const bytes = readConfinedBytesAdapter(resolve(stateDir, "private/vault"), rel, MAX_SECRET_BYTES);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r?\n$/, "");
};

const readSecretCached = (stateDir: string, ref: VaultRef, rel: string, nowMs: number): string => {
  const cacheKey = `${stateDir}\0${ref}`;
  const hit = CACHE.get(cacheKey);
  if (hit !== undefined && nowMs - hit.cachedAtMs < VAULT_TTL_MS) return hit.value;
  const file = resolve(stateDir, "private/vault", rel);
  const mtimeMs = statVaultFile(file);
  if (hit !== undefined && hit.mtimeMs === mtimeMs) {
    CACHE.set(cacheKey, { ...hit, cachedAtMs: nowMs });
    return hit.value;
  }
  const value = readVaultFile(stateDir, rel);
  CACHE.set(cacheKey, { value, mtimeMs, cachedAtMs: nowMs });
  return value;
};

export function resolveVaultSecretsAdapter(
  vaultRefs: readonly VaultRef[],
  stateDir: string,
  nowMs: number = nowMsAdapter(),
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const ref of vaultRefs) {
    const rel = vaultRelPath(ref);
    const envVal = process.env[vaultEnvKey(rel)];
    if (envVal !== undefined && envVal.length > 0) {
      out[ref] = envVal;
      continue;
    }
    const value = readSecretCached(stateDir, ref, rel, nowMs);
    if (value.length > 0) {
      out[ref] = value;
      continue;
    }
    throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${ref}`, "caller");
  }
  return out;
}

export function writeVaultSecretAdapter(stateDir: string, vaultRef: VaultRef, secretValue: string): void {
  if (secretValue.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `empty secret for ${vaultRef}`, "caller");
  const rel = vaultRelPath(vaultRef);
  writeFileAtomicAdapter(resolve(stateDir, "private/vault", rel), new TextEncoder().encode(secretValue), { mode: 0o600 });
  CACHE.delete(`${stateDir}\0${vaultRef}`);
}

export function reloadVaultCacheAdapter(vaultRefs: readonly VaultRef[], stateDir: string): number {
  clearVaultCacheAdapter();
  let resolved = 0;
  for (const ref of vaultRefs) {
    const rel = vaultRelPath(ref);
    const envVal = process.env[vaultEnvKey(rel)];
    if (envVal !== undefined && envVal.length > 0) {
      resolved += 1;
      continue;
    }
    const value = readVaultFile(stateDir, rel);
    if (value.length === 0) throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${ref}`, "caller");
    resolved += 1;
  }
  return resolved;
}
