import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createCapcliError } from "@capcli/protocol";
import { findUniquePrefixHit } from "@dyffr/contracts";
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

function isRawRow(value: unknown): value is RawRow {
  const RAW_COLUMNS = ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"];
  return typeof value === "object" && value !== null && RAW_COLUMNS.every((col) => col in value);
}

function isRawScopeMetaRow(value: unknown): value is RawScopeMetaRow {
  const META_COLUMNS = ["scope", "meta_json"];
  return typeof value === "object" && value !== null && META_COLUMNS.every((col) => col in value);
}

function readBaselineRow(db: Database, scopeOrPrefix: string, stateOrPrefix: string): ReturnType<RawSyncDbHandle["getRow"]> {
  if (scopeOrPrefix.length === 0 || stateOrPrefix.length === 0) return null;
  const rows = db
    .query(
      "SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE substr(scope, 1, length(?)) = ? AND substr(state_digest, 1, length(?)) = ?",
    )
    .all(scopeOrPrefix, scopeOrPrefix, stateOrPrefix, stateOrPrefix)
    .filter(isRawRow);
  const scopeHit = findUniquePrefixHit([...new Set(rows.map((r) => r.scope))], scopeOrPrefix);
  if (scopeHit === "miss") return null;
  if (scopeHit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous baseline scope prefix ${scopeOrPrefix}`);
  const scopedRows = rows.filter((r) => r.scope === scopeHit);
  const stateHit = findUniquePrefixHit(
    scopedRows.map((r) => r.state_digest),
    stateOrPrefix,
  );
  if (stateHit === "miss") return null;
  if (stateHit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous baseline state prefix ${stateOrPrefix}`);
  const row = scopedRows.find((r) => r.state_digest === stateHit);
  if (row === undefined) return null;
  return {
    record: {
      scope: row.scope,
      stateDigest: row.state_digest,
      cas: row.cas,
      entities: [],
      readEpoch: row.read_epoch,
      bundleSha: row.bundle_sha,
    },
    entitiesJson: row.entities_json,
  };
}

function readScopeMetaRow(db: Database, scopeOrPrefix: string): string | null {
  if (scopeOrPrefix.length === 0) return null;
  const rows = db
    .query("SELECT scope, meta_json FROM scope_meta WHERE substr(scope, 1, length(?)) = ?")
    .all(scopeOrPrefix, scopeOrPrefix)
    .filter(isRawScopeMetaRow);
  const hit = findUniquePrefixHit(
    rows.map((r) => r.scope),
    scopeOrPrefix,
  );
  if (hit === "miss") return null;
  if (hit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous scope prefix ${scopeOrPrefix}`);
  return rows.find((r) => r.scope === hit)?.meta_json ?? null;
}

function writeBaselineRow(db: Database, record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number): void {
  db.transaction(() => {
    db.run(
      "INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)",
      [record.scope, record.stateDigest, record.cas, record.readEpoch, record.bundleSha, entitiesJson],
    );
    db.run(
      "DELETE FROM baselines WHERE scope = ? AND rowid NOT IN (SELECT rowid FROM baselines WHERE scope = ? ORDER BY read_epoch DESC, rowid DESC LIMIT ?)",
      [record.scope, record.scope, maxBaselinesPerScope],
    );
  })();
}

export function openRawSyncCacheDbAdapter(dbPath: string, ddl: string): RawSyncDbHandle {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(ddl);
  return {
    getRow: (scopeOrPrefix: string, stateOrPrefix: string) => readBaselineRow(db, scopeOrPrefix, stateOrPrefix),
    putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number) =>
      writeBaselineRow(db, record, entitiesJson, maxBaselinesPerScope),
    getScopeMeta: (scopeOrPrefix: string) => readScopeMetaRow(db, scopeOrPrefix),
    putScopeMeta: (scope: string, metaJson: string) => {
      db.run("INSERT OR REPLACE INTO scope_meta (scope, meta_json) VALUES (?, ?)", [scope, metaJson]);
    },
    close: () => db.close(),
  };
}

export function sha256TextAdapter(input: string): string {
  return new Bun.CryptoHasher("sha256").update(input).digest("hex");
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
