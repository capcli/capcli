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
import {
  readBaselineCandidatesAdapter,
  readBaselineEntitiesAdapter,
  readScopeMetaCandidatesAdapter,
  writeStateAtomicAdapter,
} from "./sync-rows.adapter.js";

export function openSyncCacheDb(config: SurfaceSyncDbConfig, options?: { readonly allowRebuild?: boolean }): SyncDbHandle {
  let opened: ReturnType<typeof openRawSyncCacheDbAdapter> | undefined;
  const raw = (): ReturnType<typeof openRawSyncCacheDbAdapter> => {
    if (opened === undefined) {
      opened = openRawSyncCacheDbAdapter(config.dbPath, buildSyncCacheDdlCore(), options?.allowRebuild ?? config.allowRebuild ?? true);
      if (opened.rebuiltFromCorruption !== null) {
        writeStderrJsonLogAdapter("sync_cache_rebuilt_from_corruption", {
          quarantine_path: opened.rebuiltFromCorruption.quarantinePath,
          reason: opened.rebuiltFromCorruption.reason,
        });
      }
    }
    return opened;
  };
  return {
    get rebuiltFromCorruption() {
      return opened?.rebuiltFromCorruption ?? null;
    },
    getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
      const row = resolveBaselinePrefixHitCore(readBaselineCandidatesAdapter(raw().connection, scope, stateDigest), scope, stateDigest);
      if (row === null) return null;
      const entitiesJson = readBaselineEntitiesAdapter(raw().connection, row.scope, row.stateDigest);
      if (entitiesJson === null) return null;
      const parsed = parseJcs(entitiesJson);
      if (!Array.isArray(parsed) || !parsed.every(isJcsObject)) {
        throw createCapcliError("E_SCHEMA_DRIFT", "corrupt baseline entities_json", "engine");
      }
      return { ...row, entities: parsed };
    },
    getScopeMeta: (scopeOrPrefix: string): ScopeMetadata | null =>
      parseScopeMetadataCore(resolveScopeMetaPrefixHitCore(readScopeMetaCandidatesAdapter(raw().connection, scopeOrPrefix), scopeOrPrefix)),
    putState: (meta: ScopeMetadata, record: CachedBaselineRecord): void =>
      writeStateAtomicAdapter(
        raw().connection,
        meta.scope,
        canonicalizeJcs(stripUndefined(meta)),
        record,
        canonicalizeJcs(record.entities),
        config.maxBaselinesPerScope,
      ),
    close: () => opened?.close(),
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
