import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { JournalRow } from "@capcli/engine";
import type { JournalOutcome, Principal, Taint } from "@capcli/protocol";
import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";
import type { LiveCellSummary } from "./surface.types";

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

function withReadonlyCapcliDb<T>(dbPath: string, fn: (db: Database) => T): T {
  const db = new Database(dbPath, { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function readCellSummariesAdapter(dbPath: string, scopeKey: string): readonly LiveCellSummary[] {
  return withReadonlyCapcliDb(dbPath, (db) => {
    const cellRows = db
      .query(
        "SELECT cell_type, status, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND (? = '*' OR scope_key = ?) GROUP BY cell_type, status",
      )
      .all(scopeKey, scopeKey) as { readonly cell_type: string; readonly status: string; readonly cnt: number }[];
    const dlqRows = db
      .query("SELECT target, COUNT(*) AS cnt FROM signals WHERE status = 'dlq' AND (? = '*' OR scope_key = ?) GROUP BY target")
      .all(scopeKey, scopeKey) as { readonly target: string; readonly cnt: number }[];
    const map = new Map<string, { rows: number; statuses: Record<string, number>; quarantined: number; dlq: number }>();
    const getAcc = (cellType: string) => {
      let acc = map.get(cellType);
      if (acc === undefined) {
        acc = { rows: 0, statuses: {}, quarantined: 0, dlq: 0 };
        map.set(cellType, acc);
      }
      return acc;
    };
    for (const r of cellRows) {
      const acc = getAcc(r.cell_type);
      acc.rows += r.cnt;
      acc.statuses[r.status] = (acc.statuses[r.status] ?? 0) + r.cnt;
      if (r.status === "quarantined") acc.quarantined += r.cnt;
    }
    for (const d of dlqRows) {
      const cellType = d.target.split(".")[0]?.split(":")[0] ?? "";
      if (cellType.length > 0) getAcc(cellType).dlq += d.cnt;
    }
    return [...map.entries()].map(([cell_type, v]) => ({
      cell_type,
      rows: v.rows,
      status_counts: v.statuses,
      quarantined: v.quarantined,
      dlq: v.dlq,
    }));
  });
}

export function readCommittedCellDiffsAdapter(
  dbPath: string,
  cellType: string,
  scopeKey: string,
): readonly Pick<JournalRow, "target" | "state_diff_json">[] {
  return withReadonlyCapcliDb(
    dbPath,
    (db) =>
      db
        .query("SELECT target, state_diff_json FROM journal WHERE cell_type = ? AND outcome = 'committed' AND (? = '*' OR scope_key = ?)")
        .all(cellType, scopeKey, scopeKey) as Pick<JournalRow, "target" | "state_diff_json">[],
  );
}

export function readCommittedCellJournalRowsAdapter(dbPath: string, cellType: string, scopeKey: string): readonly JournalRow[] {
  return withReadonlyCapcliDb(
    dbPath,
    (db) =>
      db
        .query("SELECT * FROM journal WHERE cell_type = ? AND outcome = 'committed' AND (? = '*' OR scope_key = ?)")
        .all(cellType, scopeKey, scopeKey) as JournalRow[],
  );
}

export function readJournalTurnsAdapter(
  dbPath: string,
  filter: {
    readonly cellType?: string | undefined;
    readonly permitId?: string | undefined;
    readonly scopeKey: string;
    readonly sinceTs?: number | undefined;
    readonly outcome?: JournalOutcome | undefined;
    readonly sessionId?: string | undefined;
    readonly limit: number;
  },
): readonly JournalRow[] {
  const clauses: string[] = ["(? = '*' OR scope_key = ?)"];
  const params: (string | number)[] = [filter.scopeKey, filter.scopeKey];
  if (filter.cellType !== undefined) {
    clauses.push("cell_type = ?");
    params.push(filter.cellType);
  }
  if (filter.permitId !== undefined) {
    clauses.push("permit_id = ?");
    params.push(filter.permitId);
  }
  if (filter.sinceTs !== undefined) {
    clauses.push("ingest_ts >= ?");
    params.push(filter.sinceTs);
  }
  if (filter.outcome !== undefined) {
    clauses.push("outcome = ?");
    params.push(filter.outcome);
  }
  if (filter.sessionId !== undefined) {
    clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
    params.push(filter.sessionId);
  }
  params.push(filter.limit);
  const sql = `SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY ingest_ts DESC, seq DESC LIMIT ?`;
  return withReadonlyCapcliDb(dbPath, (db) => db.query(sql).all(...params) as JournalRow[]);
}

export function readJournalTurnByIdAdapter(dbPath: string, turnId: string, scopeKey: string): JournalRow | null {
  return withReadonlyCapcliDb(dbPath, (db) => {
    const row = db
      .query("SELECT * FROM journal WHERE turn_id = ? AND (? = '*' OR scope_key = ?) LIMIT 1")
      .get(turnId, scopeKey, scopeKey) as JournalRow | null;
    return row ?? null;
  });
}

export function readJournalByCorrScopedAdapter(
  dbPath: string,
  corrId: string,
  scopeKey: string,
  sessionId?: string,
): readonly JournalRow[] {
  const clauses = ["corr_id = ?", "(? = '*' OR scope_key = ?)"];
  const params: string[] = [corrId, scopeKey, scopeKey];
  if (sessionId !== undefined) {
    clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
    params.push(sessionId);
  }
  return withReadonlyCapcliDb(
    dbPath,
    (db) => db.query(`SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY seq ASC`).all(...params) as JournalRow[],
  );
}

export function readSessionJournalRowsAdapter(dbPath: string, sessionId: string, scopeKey: string): readonly JournalRow[] {
  return withReadonlyCapcliDb(
    dbPath,
    (db) =>
      db
        .query(
          "SELECT * FROM journal WHERE json_extract(audit_meta_json, '$.session_id') = ? AND (? = '*' OR scope_key = ?) ORDER BY seq ASC",
        )
        .all(sessionId, scopeKey, scopeKey) as JournalRow[],
  );
}

export function readLastJournalRowAdapter(dbPath: string, scopeKey: string): JournalRow | null {
  return withReadonlyCapcliDb(dbPath, (db) => {
    const row = db
      .query("SELECT * FROM journal WHERE (? = '*' OR scope_key = ?) ORDER BY seq DESC LIMIT 1")
      .get(scopeKey, scopeKey) as JournalRow | null;
    return row ?? null;
  });
}

export function readResourceAmbiguousCountAdapter(
  dbPath: string,
  resourceId: string | null,
  scopeKey: string,
): Readonly<Record<string, number>> {
  return withReadonlyCapcliDb(dbPath, (db) => {
    const rows = db
      .query(
        "SELECT resource_id, COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous' AND (? IS NULL OR resource_id = ?) AND (? = '*' OR scope_key = ?) GROUP BY resource_id",
      )
      .all(resourceId, resourceId, scopeKey, scopeKey) as { readonly resource_id: string; readonly cnt: number }[];
    return Object.fromEntries(rows.map((r) => [r.resource_id, r.cnt]));
  });
}

export function readPermitForCoverageAdapter(
  dbPath: string,
  permitId: string,
): {
  readonly id: string;
  readonly principal: Principal;
  readonly taint: Taint;
  readonly scope_key: string;
  readonly rights_json: string;
} | null {
  return withReadonlyCapcliDb(dbPath, (db) => {
    const row = db.query("SELECT id, principal, taint, scope_key, rights_json FROM permits WHERE id = ? LIMIT 1").get(permitId) as {
      readonly id: string;
      readonly principal: Principal;
      readonly taint: Taint;
      readonly scope_key: string;
      readonly rights_json: string;
    } | null;
    return row ?? null;
  });
}
