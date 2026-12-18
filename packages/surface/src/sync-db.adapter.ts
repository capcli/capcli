import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { asSqlRecord, reqSqlNum, reqSqlStr } from "@capcli/engine";
import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";

function readBaselineCandidates(
  db: Database,
  scopeOrPrefix: string,
  stateOrPrefix: string,
): ReturnType<RawSyncDbHandle["findBaselineCandidates"]> {
  if (scopeOrPrefix.length === 0 || stateOrPrefix.length === 0) return [];
  return db
    .query(
      "SELECT scope, state_digest, cas, read_epoch, bundle_sha FROM baselines WHERE instr(scope, ?) = 1 AND instr(state_digest, ?) = 1",
    )
    .all(scopeOrPrefix, stateOrPrefix)
    .map((row) => {
      const r = asSqlRecord(row, "sync_db");
      return {
        scope: reqSqlStr(r, "scope", "sync_db"),
        stateDigest: reqSqlStr(r, "state_digest", "sync_db"),
        cas: reqSqlStr(r, "cas", "sync_db"),
        readEpoch: reqSqlNum(r, "read_epoch", "sync_db"),
        bundleSha: reqSqlStr(r, "bundle_sha", "sync_db"),
      };
    });
}

function readBaselineEntities(db: Database, scope: string, stateDigest: string): string | null {
  const row = db.query("SELECT entities_json FROM baselines WHERE scope = ? AND state_digest = ?").get(scope, stateDigest);
  if (row === null || row === undefined) return null;
  return reqSqlStr(asSqlRecord(row, "sync_db"), "entities_json", "sync_db");
}

function readScopeMetaCandidates(db: Database, scopeOrPrefix: string): ReturnType<RawSyncDbHandle["findScopeMetaCandidates"]> {
  if (scopeOrPrefix.length === 0) return [];
  return db
    .query("SELECT scope, meta_json FROM scope_meta WHERE instr(scope, ?) = 1")
    .all(scopeOrPrefix)
    .map((row) => {
      const r = asSqlRecord(row, "sync_db");
      return { scope: reqSqlStr(r, "scope", "sync_db"), metaJson: reqSqlStr(r, "meta_json", "sync_db") };
    });
}

function writeBaselineRow(db: Database, record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number): void {
  db.transaction(() => {
    db.run("INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)", [
      record.scope,
      record.stateDigest,
      record.cas,
      record.readEpoch,
      record.bundleSha,
      entitiesJson,
    ]);
    db.run(
      "DELETE FROM baselines WHERE scope = ? AND rowid NOT IN (SELECT rowid FROM baselines WHERE scope = ? ORDER BY read_epoch DESC, rowid DESC LIMIT ?)",
      [record.scope, record.scope, maxBaselinesPerScope],
    );
  })();
}

export function openRawSyncCacheDbAdapter(dbPath: string, ddl: string): RawSyncDbHandle {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(ddl);
  return {
    findBaselineCandidates: (scopeOrPrefix: string, stateOrPrefix: string) => readBaselineCandidates(db, scopeOrPrefix, stateOrPrefix),
    readEntitiesJson: (scope: string, stateDigest: string) => readBaselineEntities(db, scope, stateDigest),
    putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number) =>
      writeBaselineRow(db, record, entitiesJson, maxBaselinesPerScope),
    findScopeMetaCandidates: (scopeOrPrefix: string) => readScopeMetaCandidates(db, scopeOrPrefix),
    putScopeMeta: (scope: string, metaJson: string) => {
      db.run("INSERT OR REPLACE INTO scope_meta (scope, meta_json) VALUES (?, ?)", [scope, metaJson]);
    },
    close: () => db.close(),
  };
}

export function loadOrCreateHmacKeyAdapter(hmacKeyPath: string): string {
  if (existsSync(hmacKeyPath)) return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
  mkdirSync(dirname(hmacKeyPath), { recursive: true, mode: 0o700 });
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const generated = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    writeFileSync(hmacKeyPath, generated, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return generated;
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "EEXIST") return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
    throw err;
  }
}
