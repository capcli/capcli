import { hmacSha256Hex, sha256Hex } from "@capcli/engine";
import { canonicalizeJcs, createCapcliError, isJcsObject, parseJcs, stripUndefined } from "@capcli/protocol";
import type { CryptoProvider, ScopeMetadata } from "@dyffr/contracts";
import type { CachedBaselineRecord, SurfaceSyncDbConfig, SyncDbHandle } from "./dyffr.types.js";
import { readEnvVarAdapter, writeStderrJsonLogAdapter } from "./runtime.adapter.js";
import {
  buildHmacMessageCore,
  buildMasterHmacInputCore,
  buildSyncCacheDdlCore,
  parseScopeMetadataCore,
  resolveBaselinePrefixHitCore,
  resolveScopeMetaPrefixHitCore,
} from "./sync-cache.core.js";
import { loadOrCreateHmacKeyAdapter, openRawSyncCacheDbAdapter } from "./sync-db.adapter.js";

export function openSyncCacheDb(config: SurfaceSyncDbConfig, options?: { readonly allowRebuild?: boolean }): SyncDbHandle {
  const raw = openRawSyncCacheDbAdapter(config.dbPath, buildSyncCacheDdlCore(), options?.allowRebuild ?? config.allowRebuild ?? true);
  if (raw.rebuiltFromCorruption !== null) {
    writeStderrJsonLogAdapter("sync_cache_rebuilt_from_corruption", {
      quarantine_path: raw.rebuiltFromCorruption.quarantinePath,
      reason: raw.rebuiltFromCorruption.reason,
    });
  }
  return {
    rebuiltFromCorruption: raw.rebuiltFromCorruption,
    getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
      const row = resolveBaselinePrefixHitCore(raw.findBaselineCandidates(scope, stateDigest), scope, stateDigest);
      if (row === null) return null;
      const entitiesJson = raw.readEntitiesJson(row.scope, row.stateDigest);
      if (entitiesJson === null) return null;
      const parsed = parseJcs(entitiesJson);
      if (!Array.isArray(parsed) || !parsed.every(isJcsObject)) {
        throw createCapcliError("E_SCHEMA_DRIFT", "corrupt baseline entities_json", "engine");
      }
      return { ...row, entities: parsed };
    },
    getScopeMeta: (scopeOrPrefix: string): ScopeMetadata | null =>
      parseScopeMetadataCore(resolveScopeMetaPrefixHitCore(raw.findScopeMetaCandidates(scopeOrPrefix), scopeOrPrefix)),
    putState: (meta: ScopeMetadata, record: CachedBaselineRecord): void =>
      raw.putState(
        meta.scope,
        canonicalizeJcs(stripUndefined(meta)),
        record,
        canonicalizeJcs(record.entities),
        config.maxBaselinesPerScope,
      ),
    close: () => raw.close(),
  };
}

export function buildSyncCryptoProvider(config: SurfaceSyncDbConfig): CryptoProvider {
  const masterKey = readEnvVarAdapter("CAPCLI_MASTER_KEY");
  const key =
    masterKey !== undefined && masterKey.length > 0
      ? sha256Hex(buildMasterHmacInputCore(masterKey))
      : loadOrCreateHmacKeyAdapter(config.hmacKeyPath);
  return { hmac: (value: string, fieldPath?: string): string => hmacSha256Hex(key, buildHmacMessageCore(value, fieldPath)) };
}
