import { Database } from "bun:sqlite";
import { asSqlRecord, optSqlStr, reqSqlNum, reqSqlStr } from "@capcli/engine";
import {
  type ChangeClass,
  type DiagnosticCode,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type PendingApplyRow,
  type PendingApplyStatus,
  type RuntimeEnv,
  createCapcliError,
  parseTargetPrefix,
} from "@capcli/protocol";
import type { SafeRetireMetrics } from "./verify.types";

const DENIAL_WINDOW_MS = 60_000;
const ENVS: readonly RuntimeEnv[] = ["dev", "sim", "prod"];
const CLASSES: readonly ChangeClass[] = ["additive_test", "additive_surface", "tightening", "loosening", "golden_edit", "retire"];
const STATUSES: readonly PendingApplyStatus[] = ["pending", "approved", "rejected", "expired"];
const DENIAL_DDL =
  "CREATE TABLE IF NOT EXISTS governance_denials (id INTEGER PRIMARY KEY AUTOINCREMENT, permit_id TEXT NOT NULL, target TEXT NOT NULL, error_code TEXT NOT NULL, ts INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS idx_gov_denials_permit_ts ON governance_denials(permit_id, ts)";
const FENCE_DDL =
  "CREATE TABLE IF NOT EXISTS cutover_fence (id INTEGER PRIMARY KEY CHECK (id = 1), locked INTEGER NOT NULL, updated_at INTEGER NOT NULL)";

function withGovDb<T>(store: EngineStoreHandle, readonly: boolean, fn: (db: Database) => T): T {
  const db = readonly ? new Database(store.dbPath, { readonly: true }) : new Database(store.dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return fn(db);
  } finally {
    db.close();
  }
}

const countOf = (rec: Record<string, ReturnType<typeof asSqlRecord>[string]> | null): number =>
  rec === null ? 0 : reqSqlNum(rec, "cnt", "governance");

function decodePendingRow(row: object): PendingApplyRow {
  const r = asSqlRecord(row, "pending_applies");
  const env = ENVS.find((v) => v === reqSqlStr(r, "env", "pending_applies"));
  const changeClass = CLASSES.find((v) => v === reqSqlStr(r, "change_class", "pending_applies"));
  const status = STATUSES.find((v) => v === reqSqlStr(r, "status", "pending_applies"));
  if (env === undefined || changeClass === undefined || status === undefined)
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt pending_applies row", "engine");
  return {
    id: reqSqlStr(r, "id", "pending_applies"),
    root_id: reqSqlStr(r, "root_id", "pending_applies"),
    bundle_sha256: reqSqlStr(r, "bundle_sha256", "pending_applies"),
    base_bundle_sha: optSqlStr(r, "base_bundle_sha", "pending_applies"),
    env,
    change_class: changeClass,
    proposed_by: reqSqlStr(r, "proposed_by", "pending_applies"),
    created_at: reqSqlNum(r, "created_at", "pending_applies"),
    status,
  };
}

export const countPendingAppliesForRootAdapter = (store: EngineStoreHandle, rootId: string): number =>
  withGovDb(store, true, (db) => {
    const row = db.query("SELECT COUNT(*) AS cnt FROM pending_applies WHERE root_id = ? AND status = 'pending'").get(rootId);
    return countOf(row === null ? null : asSqlRecord(row, "governance"));
  });

export const insertPendingApplyAdapter = (store: EngineStoreHandle, row: PendingApplyRow): PendingApplyRow =>
  withGovDb(store, false, (db) => {
    const res = db.run(
      "INSERT INTO pending_applies (id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET base_bundle_sha = excluded.base_bundle_sha, change_class = excluded.change_class, proposed_by = excluded.proposed_by, created_at = excluded.created_at, status = excluded.status WHERE pending_applies.status IN ('rejected', 'expired')",
      [row.id, row.root_id, row.bundle_sha256, row.base_bundle_sha, row.env, row.change_class, row.proposed_by, row.created_at, row.status],
    );
    if (res.changes === 0) throw createCapcliError("E_CAS_DRIFT", `pending apply ${row.id} already active`, "caller");
    return row;
  });

export const listPendingAppliesAdapter = (store: EngineStoreHandle, status?: PendingApplyStatus): readonly PendingApplyRow[] =>
  withGovDb(store, true, (db) => {
    const rows =
      status === undefined
        ? db.query("SELECT * FROM pending_applies ORDER BY created_at DESC, id ASC").all()
        : db.query("SELECT * FROM pending_applies WHERE status = ? ORDER BY created_at DESC, id ASC").all(status);
    return rows.map((r) => decodePendingRow(asSqlRecord(r, "pending_applies")));
  });

export const updatePendingApplyStatusAdapter = (
  store: EngineStoreHandle,
  pendingId: string,
  status: "approved" | "rejected",
): PendingApplyRow =>
  withGovDb(store, false, (db) => {
    const row = db.query("UPDATE pending_applies SET status = ? WHERE id = ? AND status = 'pending' RETURNING *").get(status, pendingId);
    if (row === null || row === undefined)
      throw createCapcliError("E_CONTRACT_VIOLATION", `pending apply ${pendingId} not pending`, "caller");
    return decodePendingRow(asSqlRecord(row, "pending_applies"));
  });

export const countAffectedCellsAdapter = (store: EngineStoreHandle, cellIds: readonly string[]): number =>
  cellIds.length === 0
    ? 0
    : withGovDb(store, true, (db) => {
        const row = db
          .query(`SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${cellIds.map(() => "?").join(",")})`)
          .get(...cellIds);
        return countOf(row === null ? null : asSqlRecord(row, "governance"));
      });

export const recordAndCountDenialsAdapter = (
  store: EngineStoreHandle,
  permitId: string,
  target: string,
  errorCode: DiagnosticCode,
  nowMs: number,
): number =>
  withGovDb(store, false, (db) =>
    db.transaction(() => {
      db.exec(DENIAL_DDL);
      db.run("DELETE FROM governance_denials WHERE ts < ?", [nowMs - DENIAL_WINDOW_MS]);
      db.run("INSERT INTO governance_denials (permit_id, target, error_code, ts) VALUES (?, ?, ?, ?)", [
        permitId,
        target,
        errorCode,
        nowMs,
      ]);
      const row = db
        .query("SELECT COUNT(*) AS cnt FROM governance_denials WHERE permit_id = ? AND ts >= ?")
        .get(permitId, nowMs - DENIAL_WINDOW_MS);
      return countOf(row === null ? null : asSqlRecord(row, "governance"));
    })(),
  );

export const penalizePermitAdapter = (
  store: EngineStoreHandle,
  permitId: string,
  penaltyUnits: number,
  pausedUntil: number | null,
): void => {
  withGovDb(store, false, (db) => {
    db.run("UPDATE permits SET turn_budget = MAX(0, turn_budget - ?), paused_until = ? WHERE id = ?", [
      Math.max(0, penaltyUnits),
      pausedUntil,
      permitId,
    ]);
  });
};

function groupByCell(db: Database, sql: string): Readonly<Record<string, number>> {
  const acc: Record<string, number> = {};
  for (const row of db.query(sql).all()) {
    const r = asSqlRecord(row, "governance");
    const parsed = parseTargetPrefix(reqSqlStr(r, "target", "governance"));
    if (parsed.kind === "cell") acc[parsed.cellId] = (acc[parsed.cellId] ?? 0) + reqSqlNum(r, "cnt", "governance");
  }
  return acc;
}

export const readSafeRetireMetricsAdapter = (store: EngineStoreHandle): SafeRetireMetrics =>
  withGovDb(store, true, (db) => ({
    queuedSignalsByCell: groupByCell(
      db,
      "SELECT target, COUNT(*) AS cnt FROM signals WHERE status IN ('queued', 'leased') GROUP BY target",
    ),
    pendingIoByCell: groupByCell(
      db,
      "SELECT s.target AS target, COUNT(*) AS cnt FROM io_outbox i JOIN signals s ON s.id = i.signal_id WHERE i.status IN ('pending', 'in_flight', 'ambiguous') GROUP BY s.target",
    ),
  }));

export const setCutoverFenceAdapter = (store: EngineStoreHandle, locked: boolean): void => {
  withGovDb(store, false, (db) => {
    db.exec(FENCE_DDL);
    db.run(
      "INSERT INTO cutover_fence (id, locked, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET locked = excluded.locked, updated_at = excluded.updated_at",
      [locked ? 1 : 0, Date.now()],
    );
  });
};

export const readLeasedTurnCountAdapter = (store: EngineStoreHandle): number =>
  withGovDb(store, true, (db) => {
    const row = db.query("SELECT COUNT(*) AS cnt FROM signals WHERE status = 'leased'").get();
    return countOf(row === null ? null : asSqlRecord(row, "governance"));
  });

export const expireStaleSignalsAdapter = (store: EngineStoreHandle): number =>
  withGovDb(
    store,
    false,
    (db) =>
      db.run("UPDATE signals SET status = 'expired' WHERE status = 'queued' AND deliver_at < ?", [
        Date.now() - FROZEN_LIMITS.DLQ_MAX_AGE_MS,
      ]).changes,
  );
