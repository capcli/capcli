import type { Database } from "bun:sqlite";
import { type SqlScalar, createCapcliError } from "@capcli/protocol";
import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types.js";

type SqlRecord = { readonly [columnName: string]: SqlScalar };
const reqSqlStr = (rec: SqlRecord, key: string): string => {
  const v = rec[key];
  if (typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite text column ${key}`, "engine");
  return v;
};
const reqSqlNum = (rec: SqlRecord, key: string): number => {
  const v = rec[key];
  if (typeof v !== "number" || !Number.isFinite(v))
    throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite numeric column ${key}`, "engine");
  return v;
};
const prefixUpper = (prefix: string): string => `${prefix}\u{10FFFF}`;

export function readBaselineCandidatesAdapter(
  db: Database,
  scope: string,
  state: string,
): ReturnType<RawSyncDbHandle["findBaselineCandidates"]> {
  if (scope.length === 0 || state.length === 0) return [];
  return db
    .query<SqlRecord, string[]>(
      "SELECT scope, state_digest, cas, read_epoch, bundle_sha FROM baselines WHERE scope >= ? AND scope < ? AND state_digest >= ? AND state_digest < ?",
    )
    .all(scope, prefixUpper(scope), state, prefixUpper(state))
    .map((r) => ({
      scope: reqSqlStr(r, "scope"),
      stateDigest: reqSqlStr(r, "state_digest"),
      cas: reqSqlStr(r, "cas"),
      readEpoch: reqSqlNum(r, "read_epoch"),
      bundleSha: reqSqlStr(r, "bundle_sha"),
    }));
}
export function readBaselineEntitiesAdapter(db: Database, scope: string, stateDigest: string): string | null {
  const row = db
    .query<SqlRecord, string[]>("SELECT entities_json FROM baselines WHERE scope = ? AND state_digest = ?")
    .get(scope, stateDigest);
  if (row === null || row === undefined) return null;
  return reqSqlStr(row, "entities_json");
}
export function readScopeMetaCandidatesAdapter(db: Database, scope: string): ReturnType<RawSyncDbHandle["findScopeMetaCandidates"]> {
  if (scope.length === 0) return [];
  return db
    .query<SqlRecord, string[]>("SELECT scope, meta_json FROM scope_meta WHERE scope >= ? AND scope < ?")
    .all(scope, prefixUpper(scope))
    .map((r) => ({ scope: reqSqlStr(r, "scope"), metaJson: reqSqlStr(r, "meta_json") }));
}
export function writeStateAtomicAdapter(
  db: Database,
  scope: string,
  meta: string,
  record: CachedBaselineRecord,
  entities: string,
  maxPer: number,
): void {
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
  })();
}
