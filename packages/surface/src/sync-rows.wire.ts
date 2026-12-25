import { reqSqlNum, reqSqlStr } from "@capcli/protocol";
import type { SqliteSession } from "@capcli/runtime";
import type { CachedBaselineRecord, RawSyncDbHandle, SqlRowRecord } from "./transport.types.js";

const prefixUpper = (prefix: string): string => `${prefix}\u{10FFFF}`;

export function readBaselineCandidates(
  db: SqliteSession,
  scope: string,
  state: string,
): ReturnType<RawSyncDbHandle["findBaselineCandidates"]> {
  if (scope.length === 0 || state.length === 0) return [];
  return db
    .all<SqlRowRecord>(
      "SELECT scope, state_digest, cas, read_epoch, bundle_sha FROM baselines WHERE scope >= ? AND scope < ? AND state_digest >= ? AND state_digest < ?",
      [scope, prefixUpper(scope), state, prefixUpper(state)],
    )
    .map((r) => ({
      scope: reqSqlStr(r["scope"], "scope"),
      stateDigest: reqSqlStr(r["state_digest"], "state_digest"),
      cas: reqSqlStr(r["cas"], "cas"),
      readEpoch: reqSqlNum(r["read_epoch"], "read_epoch"),
      bundleSha: reqSqlStr(r["bundle_sha"], "bundle_sha"),
    }));
}

export function readBaselineEntities(db: SqliteSession, scope: string, stateDigest: string): string | null {
  const row = db.get<SqlRowRecord>("SELECT entities_json FROM baselines WHERE scope = ? AND state_digest = ?", [scope, stateDigest]);
  if (row === null) return null;
  return reqSqlStr(row["entities_json"], "entities_json");
}

export function readScopeMetaCandidates(db: SqliteSession, scope: string): ReturnType<RawSyncDbHandle["findScopeMetaCandidates"]> {
  if (scope.length === 0) return [];
  return db
    .all<SqlRowRecord>("SELECT scope, meta_json FROM scope_meta WHERE scope >= ? AND scope < ?", [scope, prefixUpper(scope)])
    .map((r) => ({ scope: reqSqlStr(r["scope"], "scope"), metaJson: reqSqlStr(r["meta_json"], "meta_json") }));
}

export function writeStateAtomic(input: {
  readonly db: SqliteSession;
  readonly scope: string;
  readonly meta: string;
  readonly record: CachedBaselineRecord;
  readonly entities: string;
  readonly maxPer: number;
}): void {
  const { db, scope, meta, record, entities, maxPer } = input;
  db.transaction(() => {
    db.run("INSERT OR REPLACE INTO scope_meta (scope, meta_json) VALUES (?, ?)", [scope, meta]);
    db.run("INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)", [
      record.scope,
      record.stateDigest,
      record.cas,
      record.readEpoch,
      record.bundleSha,
      entities,
    ]);
    db.run(
      "DELETE FROM baselines WHERE rowid IN (SELECT rowid FROM baselines WHERE scope = ? ORDER BY read_epoch DESC, rowid DESC LIMIT -1 OFFSET ?)",
      [record.scope, maxPer],
    );
  });
}
