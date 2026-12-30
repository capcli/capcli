import { DiagCode, canonicalizeJcs, createCapcliError, isArrayOf, isJcsObject, parseJcs, stripUndefined } from "@capcli/protocol";
import { hmacSha256Hex, readEnvVar, sha256Hex } from "@capcli/runtime";
import type { CryptoProvider, ScopeMetadata } from "@dyffr/contracts";
import { openRawSyncCacheDb } from "./sync-db.wire.js";
import { loadOrCreateHmacKey } from "./sync-key.wire.js";
import { readBaselineCandidates, readBaselineEntities, readScopeMetaCandidates, writeStateAtomic } from "./sync-rows.wire.js";
import { parseScopeMetadataCore, resolveBaselinePrefixHitCore, resolveScopeMetaPrefixHitCore } from "./sync-scope-meta.core.js";
import type { CachedBaselineRecord, SurfaceSyncDbConfig, SyncDbHandle, SyncRebuildOutcome } from "./transport.types.js";

const SYNC_CACHE_DDL = [
  "CREATE TABLE IF NOT EXISTS baselines (scope TEXT NOT NULL, state_digest TEXT NOT NULL, cas TEXT NOT NULL, read_epoch INTEGER NOT NULL, bundle_sha TEXT NOT NULL, entities_json TEXT NOT NULL, PRIMARY KEY (scope, state_digest))",
  "CREATE TABLE IF NOT EXISTS scope_meta (scope TEXT PRIMARY KEY, meta_json TEXT NOT NULL)",
].join("; ");

export function openSyncCacheDb(config: SurfaceSyncDbConfig, options?: { readonly allowRebuild?: boolean }): SyncDbHandle {
  let opened: ReturnType<typeof openRawSyncCacheDb> | undefined;
  let hmacKey: string | undefined;
  let rebuildReported = false;
  const raw = (): ReturnType<typeof openRawSyncCacheDb> => {
    if (opened === undefined) {
      opened = openRawSyncCacheDb(config.dbPath, SYNC_CACHE_DDL, options?.allowRebuild ?? config.allowRebuild ?? true);
    }
    return opened;
  };
  return {
    consumeRebuildOutcome: (): SyncRebuildOutcome | null => {
      if (rebuildReported || opened === undefined) return null;
      rebuildReported = true;
      return opened.rebuiltFromCorruption;
    },
    hmacKey: (): string => {
      if (hmacKey === undefined) hmacKey = loadOrCreateHmacKey(config.hmacKeyPath);
      return hmacKey;
    },
    getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
      const row = resolveBaselinePrefixHitCore(readBaselineCandidates(raw().connection, scope, stateDigest), scope, stateDigest);
      if (row === null) return null;
      const entitiesJson = readBaselineEntities(raw().connection, row.scope, row.state_digest);
      if (entitiesJson === null) return null;
      const parsed = parseJcs(entitiesJson);
      if (!isArrayOf(parsed) || !parsed.every(isJcsObject)) {
        throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt baseline entities_json", culprit: "engine" });
      }
      return { ...row, entities: parsed };
    },
    getScopeMeta: (scopeOrPrefix: string): ScopeMetadata | null =>
      parseScopeMetadataCore(resolveScopeMetaPrefixHitCore(readScopeMetaCandidates(raw().connection, scopeOrPrefix), scopeOrPrefix)),
    putState: (meta: ScopeMetadata, record: CachedBaselineRecord): void =>
      writeStateAtomic({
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

export function buildSyncCryptoProvider(db: SyncDbHandle): CryptoProvider {
  const masterKey = readEnvVar("CAPCLI_MASTER_KEY");
  const key = masterKey !== undefined && masterKey.length > 0 ? sha256Hex(`capcli:sync_hmac:${masterKey}`) : db.hmacKey();
  return {
    hmac: (value: string, fieldPath?: string): string => hmacSha256Hex(key, fieldPath !== undefined ? `${fieldPath}\0${value}` : value),
  };
}
