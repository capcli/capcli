import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";

interface RawRow {
  readonly scope: string;
  readonly state_digest: string;
  readonly cas: string;
  readonly read_epoch: number;
  readonly bundle_sha: string;
  readonly entities_json: string;
}

interface RawScopeMetaRow {
  readonly scope: string;
  readonly meta_json: string;
}

function hasProps<const K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> {
  return typeof value === "object" && value !== null && keys.every((k) => k in value);
}

function isRawRow(value: unknown): value is RawRow {
  return hasProps(value, ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"]);
}

function isRawScopeMetaRow(value: unknown): value is RawScopeMetaRow {
  return hasProps(value, ["scope", "meta_json"]);
}

function readBaselineCandidates(
  db: Database,
  scopeOrPrefix: string,
  stateOrPrefix: string,
): ReturnType<RawSyncDbHandle["findBaselineCandidates"]> {
  if (scopeOrPrefix.length === 0 || stateOrPrefix.length === 0) return [];
  return db
    .query(
      "SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE substr(scope, 1, length(?)) = ? AND substr(state_digest, 1, length(?)) = ?",
    )
    .all(scopeOrPrefix, scopeOrPrefix, stateOrPrefix, stateOrPrefix)
    .filter(isRawRow)
    .map((r) => ({
      scope: r.scope,
      stateDigest: r.state_digest,
      cas: r.cas,
      readEpoch: r.read_epoch,
      bundleSha: r.bundle_sha,
      entitiesJson: r.entities_json,
    }));
}

function readScopeMetaCandidates(db: Database, scopeOrPrefix: string): ReturnType<RawSyncDbHandle["findScopeMetaCandidates"]> {
  if (scopeOrPrefix.length === 0) return [];
  return db
    .query("SELECT scope, meta_json FROM scope_meta WHERE substr(scope, 1, length(?)) = ?")
    .all(scopeOrPrefix, scopeOrPrefix)
    .filter(isRawScopeMetaRow)
    .map((r) => ({ scope: r.scope, metaJson: r.meta_json }));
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
  mkdirSync(dirname(hmacKeyPath), { recursive: true });
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const generated = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    writeFileSync(hmacKeyPath, generated, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return generated;
  } catch {
    return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
  }
}
