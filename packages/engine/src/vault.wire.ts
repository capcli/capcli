import { type VaultRef, assertSafeRelativePath, createCapcliError } from "@capcli/protocol";
import { readConfinedBytesAdapter, writeFileAtomicAdapter } from "./fs-safe.adapter.js";
import { nowMsAdapter } from "./runtime.adapter.js";
import {
  clearVaultCacheAdapter,
  deleteVaultCacheAdapter,
  readVaultCacheAdapter,
  readVaultEnvAdapter,
  writeVaultCacheAdapter,
} from "./vault.adapter.js";

const MAX_SECRET_BYTES = 65_536;
const vaultRelPath = (ref: VaultRef): string => assertSafeRelativePath(ref.replace(/^vault:\/\//, ""));
const vaultEnvKey = (rel: string): string => `CAPCLI_SECRET_${rel.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
const vaultRoot = (stateDir: string): string => `${stateDir}/private/vault`;

const resolveOneSecret = (stateDir: string, ref: VaultRef, nowMs: number): string => {
  const rel = vaultRelPath(ref);
  const envVal = readVaultEnvAdapter(vaultEnvKey(rel));
  if (envVal !== undefined) return envVal;
  const cacheKey = `${stateDir}\0${ref}`;
  const cached = readVaultCacheAdapter(cacheKey, `${vaultRoot(stateDir)}/${rel}`, nowMs);
  if (cached.hit) return cached.value;
  const bytes = readConfinedBytesAdapter(vaultRoot(stateDir), rel, MAX_SECRET_BYTES);
  const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r?\n$/, "");
  if (value.length === 0) throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${ref}`, "caller");
  writeVaultCacheAdapter(cacheKey, value, cached.mtimeMs, nowMs);
  return value;
};

export function resolveVaultSecrets(
  vaultRefs: readonly VaultRef[],
  stateDir: string,
  nowMs: number = nowMsAdapter(),
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const ref of vaultRefs) out[ref] = resolveOneSecret(stateDir, ref, nowMs);
  return out;
}

export function writeVaultSecret(stateDir: string, vaultRef: VaultRef, secretValue: string): void {
  if (secretValue.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `empty secret for ${vaultRef}`, "caller");
  const rel = vaultRelPath(vaultRef);
  writeFileAtomicAdapter(`${vaultRoot(stateDir)}/${rel}`, new TextEncoder().encode(secretValue), { mode: 0o600 });
  deleteVaultCacheAdapter(`${stateDir}\0${vaultRef}`);
}

export function reloadVaultCache(vaultRefs: readonly VaultRef[], stateDir: string): number {
  clearVaultCacheAdapter();
  const nowMs = nowMsAdapter();
  for (const ref of vaultRefs) resolveOneSecret(stateDir, ref, nowMs);
  return vaultRefs.length;
}
