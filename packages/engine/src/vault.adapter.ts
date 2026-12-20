import { statSync } from "node:fs";

const VAULT_TTL_MS = 30_000;

interface CachedSecret {
  readonly value: string;
  readonly mtimeMs: number;
  readonly cachedAtMs: number;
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

export function readVaultCacheAdapter(
  cacheKey: string,
  filePath: string,
  nowMs: number,
): { readonly hit: true; readonly value: string } | { readonly hit: false; readonly mtimeMs: number } {
  const hit = CACHE.get(cacheKey);
  if (hit !== undefined && nowMs - hit.cachedAtMs < VAULT_TTL_MS) return { hit: true, value: hit.value };
  const mtimeMs = statSync(filePath).mtimeMs;
  if (hit !== undefined && hit.mtimeMs === mtimeMs) {
    CACHE.set(cacheKey, { ...hit, cachedAtMs: nowMs });
    return { hit: true, value: hit.value };
  }
  return { hit: false, mtimeMs };
}

export function writeVaultCacheAdapter(cacheKey: string, value: string, mtimeMs: number, nowMs: number): void {
  CACHE.set(cacheKey, { value, mtimeMs, cachedAtMs: nowMs });
}
