import { DiagCode, isArrayOf } from "@capcli/protocol";
import { canonicalizeJcs, createCapcliError, isJcsObject, parseJcs, stripUndefined } from "@capcli/protocol";
import { readEnvVar } from "@capcli/runtime";
import { hmacSha256Hex, sha256Hex } from "@capcli/runtime";
import type { CryptoProvider, ScopeMetadata } from "@dyffr/contracts";
import type { CachedBaselineRecord, SurfaceSyncDbConfig, SyncDbHandle } from "./dyffr.types.js";
import { buildHmacMessageCore, buildMasterHmacInputCore, buildSyncCacheDdlCore } from "./sync-cache-schema.core.js";
import { loadOrCreateHmacKeyAdapter, openRawSyncCacheDbAdapter } from "./sync-db.adapter.js";
import {
  readBaselineCandidatesAdapter,
  readBaselineEntitiesAdapter,
  readScopeMetaCandidatesAdapter,
  writeStateAtomicAdapter,
} from "./sync-rows.adapter.js";
import { parseScopeMetadataCore, resolveBaselinePrefixHitCore, resolveScopeMetaPrefixHitCore } from "./sync-scope-meta.core.js";

export function openSyncCacheDb(config: SurfaceSyncDbConfig, options?: { readonly allowRebuild?: boolean }): SyncDbHandle {
  let opened: ReturnType<typeof openRawSyncCacheDbAdapter> | undefined;
  const raw = (): ReturnType<typeof openRawSyncCacheDbAdapter> => {
    if (opened === undefined) {
      opened = openRawSyncCacheDbAdapter(config.dbPath, buildSyncCacheDdlCore(), options?.allowRebuild ?? config.allowRebuild ?? true);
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
      if (!isArrayOf(parsed) || !parsed.every(isJcsObject)) {
        throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt baseline entities_json", culprit: "engine" });
      }
      return { ...row, entities: parsed };
    },
    getScopeMeta: (scopeOrPrefix: string): ScopeMetadata | null =>
      parseScopeMetadataCore(resolveScopeMetaPrefixHitCore(readScopeMetaCandidatesAdapter(raw().connection, scopeOrPrefix), scopeOrPrefix)),
    putState: (meta: ScopeMetadata, record: CachedBaselineRecord): void =>
      writeStateAtomicAdapter({
        db: raw().connection,
        scope: meta.scope,
        meta: canonicalizeJcs(stripUndefined(meta)),
        record,
        entities: canonicalizeJcs(record.entities),
        maxPer: config.maxBaselinesPerScope,
      }),
    close: () => opened?.close(),
  };
}

export function buildSyncCryptoProvider(config: SurfaceSyncDbConfig): CryptoProvider {
  const masterKey = readEnvVar("CAPCLI_MASTER_KEY");
  const key =
    masterKey !== undefined && masterKey.length > 0
      ? sha256Hex(buildMasterHmacInputCore(masterKey))
      : loadOrCreateHmacKeyAdapter(config.hmacKeyPath);
  return { hmac: (value: string, fieldPath?: string): string => hmacSha256Hex(key, buildHmacMessageCore(value, fieldPath)) };
}
