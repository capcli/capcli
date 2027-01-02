import {
  DAY_MS,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  FROZEN_LIMITS,
  type LifecycleSweepResult,
  type SafeRetireMetrics,
  assertSafeRelativePath,
  canonicalizeJcs,
  failCore,
  fromEntries,
  messageOfTarget,
  parseSignalTarget,
  safeTargetCellParts,
  utf8Bytes,
} from "@capcli/protocol";
import {
  type SqlScalar,
  type SqliteSession,
  fileExists,
  readFileSize,
  readFreeDiskPct,
  writeAtomicBytes,
  zstdCompressBytes,
} from "@capcli/runtime";
import type {
  CellCountRecord,
  EngineMetricsSnapshot,
  EngineScopedCounts,
  EngineStore,
  JournalInsert,
  JournalRow,
  JournalSqlRow,
  MirrorBinding,
  TransitionCountRecord,
  TransitionGroupSqlRow,
} from "./engine.types.js";
import { openEngineStore, readActiveRegistry } from "./instance.wire.js";
import { buildMirrorArchiveKeyCore } from "./mirror.core.js";
import { assertMirrorFreshForWrite, s3PutObject, shipMirrorForWrite } from "./mirror.wire.js";
import {
  buildJournalArchiveFilenameCore,
  decodeJournalRow,
  inFilterClauseCore,
  mergeClauseSetsCore,
  whereSqlOf,
  withScopeClauseCore,
} from "./store-schema.core.js";
import {
  bumpMutationSeq,
  countRows,
  inImmediateTxn,
  latchMirrorFenceOnError,
  mirrorSyncEnabledForStore,
  readWriteSeq,
  withStoreDb,
} from "./store.wire.js";

const queryJournalRows = (
  store: EngineStore,
  clauses: readonly string[],
  tailSql: string,
  params: readonly SqlScalar[],
): readonly JournalRow[] =>
  withStoreDb(store, "ro", (db) =>
    db.all<JournalSqlRow>(`SELECT * FROM journal ${whereSqlOf(clauses)} ${tailSql}`, params).map(decodeJournalRow),
  );
export function readCommittedCellJournalRows(store: EngineStore, cellType: string, scopeKey: string): readonly JournalRow[] {
  const scoped = withScopeClauseCore(["cell_type = ?", "outcome = 'committed'"], [cellType], scopeKey);
  return queryJournalRows(store, scoped.clauses, "ORDER BY seq ASC", scoped.params);
}
export function readJournalTurnById(store: EngineStore, turnId: string, scopeKey: string): JournalRow | null {
  const scoped = withScopeClauseCore(["turn_id = ?"], [turnId], scopeKey);
  return queryJournalRows(store, scoped.clauses, "LIMIT 1", scoped.params)[0] ?? null;
}
export function readJournalByCorrScoped(store: EngineStore, corrId: string, scopeKey: string, sessionId?: string): readonly JournalRow[] {
  const scoped = withScopeClauseCore(["corr_id = ?"], [corrId], scopeKey);
  const clauses = sessionId !== undefined ? [...scoped.clauses, "json_extract(audit_meta_json, '$.session_id') = ?"] : scoped.clauses;
  const params = sessionId !== undefined ? [...scoped.params, sessionId] : scoped.params;
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
}
export function readSessionJournalRows(store: EngineStore, sessionId: string, scopeKey: string): readonly JournalRow[] {
  const scoped = withScopeClauseCore(["json_extract(audit_meta_json, '$.session_id') = ?"], [sessionId], scopeKey);
  return queryJournalRows(store, scoped.clauses, "ORDER BY seq ASC", scoped.params);
}
export function readLastJournalRow(store: EngineStore, scopeKey: string): JournalRow | null {
  const scoped = withScopeClauseCore([], [], scopeKey);
  return queryJournalRows(store, scoped.clauses, "ORDER BY seq DESC LIMIT 1", scoped.params)[0] ?? null;
}
export function readCommittedTransitionCounts(store: EngineStore, cellType: string, scopeKey: string): readonly TransitionCountRecord[] {
  const scoped = scopeKey !== "*";
  const sql = `SELECT target, json_extract(state_diff_json, '$.before.status') AS from_status, json_extract(state_diff_json, '$.after.status') AS to_status, COUNT(*) AS cnt FROM journal WHERE cell_type = ? AND outcome = 'committed'${scoped ? " AND scope_key = ?" : ""} AND state_diff_json IS NOT NULL GROUP BY target, from_status, to_status`;
  return withStoreDb(store, "ro", (db) =>
    db
      .all<TransitionGroupSqlRow>(sql, scoped ? [cellType, scopeKey] : [cellType])
      .filter((r): r is TransitionGroupSqlRow & { readonly to_status: string } => r.to_status !== null)
      .map((r) => {
        let message: string;
        try {
          message = messageOfTarget(r.target);
        } catch {
          message = r.target;
        }
        return { message, fromStatus: r.from_status, toStatus: r.to_status, count: r.cnt };
      }),
  );
}

export function readColdJournalRows(store: EngineStore, cutoffTs: number, maxJournalHotDays: number): readonly JournalRow[] {
  return withStoreDb(store, "ro", (db) =>
    db
      .all<JournalSqlRow>("SELECT * FROM journal WHERE ingest_ts < ? ORDER BY seq ASC LIMIT 1000", [cutoffTs - maxJournalHotDays * DAY_MS])
      .map(decodeJournalRow),
  );
}
export function deleteArchivedJournalRows(store: EngineStore, seqs: readonly number[]): number {
  if (seqs.length === 0) return 0;
  return inImmediateTxn(store, (db) => {
    let total = 0;
    for (let i = 0; i < seqs.length; i += 500) {
      const chunk = seqs.slice(i, i + 500);
      total += db.run(`DELETE FROM journal WHERE seq IN (${chunk.map(() => "?").join(", ")})`, chunk).changes;
    }
    if (total > 0) bumpMutationSeq(db, "meta");
    return total;
  });
}

interface SystemJournalInput
  extends Pick<
    JournalRow,
    "turn_id" | "target" | "cell_type" | "partition_key" | "scope_key" | "state_epoch" | "schema_ver" | "taint" | "post_state_zst"
  > {
  readonly nowMs: number;
  readonly state_diff_json: string;
  readonly commit_seq: number;
}

export function systemJournalInsert(input: SystemJournalInput): JournalInsert {
  return {
    turn_id: input.turn_id,
    signal_id: "",
    corr_id: "",
    target: input.target,
    cell_type: input.cell_type,
    partition_key: input.partition_key,
    scope_key: input.scope_key,
    permit_id: "",
    audit_meta_json: null,
    input_json: "{}",
    pre_state_json: null,
    prefetched_json: null,
    ctx_ts: input.nowMs,
    outcome: "committed",
    duration_ms: 0,
    attempts: 0,
    budget_spent: 0,
    error_code: null,
    state_diff_json: input.state_diff_json,
    effects_json: "[]",
    logs_json: "[]",
    ingest_ts: input.nowMs,
    commit_seq: input.commit_seq,
    state_epoch: input.state_epoch,
    schema_ver: input.schema_ver,
    taint: input.taint,
    deleted_at: null,
    post_state_zst: input.post_state_zst,
  };
}

export function insertJournalInTxn(db: SqliteSession, row: JournalInsert): void {
  db.run(
    "INSERT OR IGNORE INTO journal (turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json, prefetched_json, ctx_ts, outcome, duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts, commit_seq, state_epoch, schema_ver, taint, deleted_at, post_state_zst) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      row.turn_id,
      row.signal_id,
      row.corr_id,
      row.target,
      row.cell_type,
      row.partition_key,
      row.scope_key,
      row.permit_id,
      row.audit_meta_json,
      row.input_json,
      row.pre_state_json,
      row.prefetched_json,
      row.ctx_ts,
      row.outcome,
      row.duration_ms,
      row.attempts,
      row.budget_spent,
      row.error_code,
      row.state_diff_json,
      row.effects_json,
      row.logs_json,
      row.ingest_ts,
      row.commit_seq ?? null,
      row.state_epoch ?? 0,
      row.schema_ver ?? 1,
      row.taint ?? "clean",
      row.deleted_at ?? null,
      row.post_state_zst ?? null,
    ],
  );
}

export interface JournalTailFilter {
  readonly afterSeq: number;
  readonly limit: number;
  readonly cellTypes?: readonly string[] | undefined;
  readonly scopeKeys?: readonly string[] | undefined;
  readonly outcomes?: readonly string[] | undefined;
}

export function readJournalTailRows(store: EngineStore, filter: JournalTailFilter): readonly JournalRow[] {
  const { clauses, params } = mergeClauseSetsCore(
    { clauses: ["commit_seq IS NOT NULL", "commit_seq > ?"], params: [filter.afterSeq] },
    inFilterClauseCore("cell_type", filter.cellTypes, true),
    inFilterClauseCore("scope_key", filter.scopeKeys, true),
    inFilterClauseCore("outcome", filter.outcomes),
  );
  return withStoreDb(store, "ro", (db) =>
    db
      .all<JournalSqlRow>(`SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY commit_seq ASC LIMIT ?`, [...params, filter.limit])
      .map(decodeJournalRow),
  );
}

export function readMinRetainedCommitSeq(store: EngineStore): number | null {
  return withStoreDb(
    store,
    "ro",
    (db) =>
      db.get<{ min_seq: number | null }>("SELECT MIN(commit_seq) AS min_seq FROM journal WHERE commit_seq IS NOT NULL")?.min_seq ?? null,
  );
}

export async function runLifecycleSweep(
  store: EngineStore,
  nowMs: number,
  journalArchiveDir: string | null,
  mirror?: MirrorBinding,
  maxJournalHotDays?: number,
): Promise<LifecycleSweepResult> {
  const lease = await assertMirrorFreshForWrite(store, mirror, nowMs);
  const writeSeqBefore = readWriteSeq(store);
  const archived_journal_rows =
    journalArchiveDir === null ? 0 : await archiveColdJournal(store, nowMs, journalArchiveDir, mirror, maxJournalHotDays);
  const swept = sweepLifecycleRows(store, nowMs);
  if (mirrorSyncEnabledForStore(store) && readWriteSeq(store) !== writeSeqBefore) await shipMirrorForWrite(store, mirror, nowMs, lease);
  return { ...swept, archived_journal_rows };
}

async function archiveColdJournal(
  store: EngineStore,
  nowMs: number,
  journalArchiveDir: string,
  mirror: MirrorBinding | undefined,
  maxJournalHotDays: number | undefined,
): Promise<number> {
  const hotDays = maxJournalHotDays ?? readActiveRegistry(store)?.limits.max_journal_hot_days ?? DEFAULT_SYSTEM_LIMITS.max_journal_hot_days;
  const coldRows = readColdJournalRows(store, nowMs, hotDays);
  if (coldRows.length === 0) return 0;
  const seqs = coldRows.map((r) => r.seq);
  const archiveName = buildJournalArchiveFilenameCore(seqs[0] ?? 0, seqs[seqs.length - 1] ?? 0);
  const archiveBytes = zstdCompressBytes(utf8Bytes(canonicalizeJcs(coldRows)));
  writeAtomicBytes(`${journalArchiveDir}/${assertSafeRelativePath(archiveName)}`, archiveBytes, { mode: 0o600 });
  if (mirror !== undefined) await shipArchiveToMirror(store, mirror, archiveName, archiveBytes);
  return deleteArchivedJournalRows(store, seqs);
}

async function shipArchiveToMirror(
  store: EngineStore,
  mirror: MirrorBinding,
  archiveName: string,
  archiveBytes: Uint8Array,
): Promise<void> {
  const url = buildMirrorArchiveKeyCore(mirror.config.uri, archiveName);
  let etag: string | null;
  try {
    etag = await s3PutObject(url, {}, archiveBytes, mirror.s3);
  } catch (err) {
    latchMirrorFenceOnError(store, err);
    throw err;
  }
  if (etag === null || etag.length === 0) failCore(DiagCode.E_MIRROR_IO, `mirror archive PUT missing etag ${archiveName}`, "engine");
}

function sweepLifecycleRows(store: EngineStore, nowMs: number): { readonly tombstones_deleted: number; readonly blobs_deleted: number } {
  return inImmediateTxn(store, (db) => {
    const tombstones_deleted = db.run("DELETE FROM cells WHERE deleted_at IS NOT NULL AND deleted_at <= ?", [
      nowMs - FROZEN_LIMITS.TOMBSTONE_GRACE_MS,
    ]).changes;
    const blobs_deleted = db.run("DELETE FROM blobs WHERE created_at <= ? AND sha256 NOT IN (SELECT sha256 FROM blob_refs)", [
      nowMs - FROZEN_LIMITS.BLOB_GC_GRACE_MS,
    ]).changes;
    if (tombstones_deleted + blobs_deleted > 0) bumpMutationSeq(db, "meta");
    return { tombstones_deleted, blobs_deleted };
  });
}

export function readEngineMetricsSnapshot(store: EngineStore): EngineMetricsSnapshot {
  return {
    ...readEngineDbCounts(store),
    walBytes: readFileSize(`${store.dbPath}-wal`),
    freeDiskPct: readFreeDiskPct(store.dbPath),
  };
}

type EngineDbCounts = Pick<EngineMetricsSnapshot, "quarantinedCells" | "dlqDepth" | "ambiguousIo" | "secretLeaks">;

export const readEngineDbCounts = (store: EngineStore): EngineDbCounts =>
  withStoreDb(store, "ro", (db) => ({
    quarantinedCells: countRows(db, "SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL"),
    dlqDepth: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'"),
    ambiguousIo: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'"),
    secretLeaks: countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'"),
  }));

export function readEngineScopedCounts(store: EngineStore, scopeKey: string, cellStatusValue: string): EngineScopedCounts {
  const scoped = scopeKey !== "*";
  const sc = scoped ? " AND scope_key = ?" : "";
  const p = scoped ? [scopeKey] : [];
  return withStoreDb(store, "ro", (db) => ({
    quarantinedCells: countRows(db, `SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL${sc}`, p),
    dlqDepth: countRows(db, `SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'${sc}`, p),
    ambiguousIo: countRows(db, `SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'${sc}`, p),
    statusCells: countRows(
      db,
      `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND status = 'active' AND json_extract(json_state, '$.status') = ?${sc}`,
      [cellStatusValue, ...p],
    ),
  }));
}

function aggregateCellCounts(store: EngineStore, scopeKey: string, cellType?: string): readonly CellCountRecord[] {
  return withStoreDb(store, "ro", (db) => {
    const cellClauses = ["deleted_at IS NULL"];
    const cellParams: SqlScalar[] = [];
    if (cellType !== undefined) {
      cellClauses.push("cell_type = ?");
      cellParams.push(cellType);
    }
    const cellScoped = withScopeClauseCore(cellClauses, cellParams, scopeKey);
    const dlqScoped = withScopeClauseCore(["status = 'dlq'"], [], scopeKey);
    const cellRows = db.all<{ cell_type: string; status: string; cnt: number }>(
      `SELECT cell_type, status, COUNT(*) AS cnt FROM cells ${whereSqlOf(cellScoped.clauses)} GROUP BY cell_type, status`,
      cellScoped.params,
    );
    const dlqRows = db.all<{ target: string; cnt: number }>(
      `SELECT target, COUNT(*) AS cnt FROM signals ${whereSqlOf(dlqScoped.clauses)} GROUP BY target`,
      dlqScoped.params,
    );
    const map = new Map<string, { rows: number; statusCounts: Record<string, number>; quarantined: number; dlq: number }>();
    const getAcc = (ct: string) => {
      let acc = map.get(ct);
      if (acc === undefined) {
        acc = { rows: 0, statusCounts: {}, quarantined: 0, dlq: 0 };
        map.set(ct, acc);
      }
      return acc;
    };
    for (const r of cellRows) {
      const acc = getAcc(r.cell_type);
      acc.rows += r.cnt;
      acc.statusCounts[r.status] = (acc.statusCounts[r.status] ?? 0) + r.cnt;
      if (r.status === "quarantined") acc.quarantined += r.cnt;
    }
    for (const d of dlqRows) {
      const { cell_type: cellId } = safeTargetCellParts(d.target);
      if (cellId.length > 0 && (cellType === undefined || cellId === cellType)) getAcc(cellId).dlq += d.cnt;
    }
    return [...map.entries()].map(([ct, v]) => ({
      cellType: ct,
      rows: v.rows,
      statusCounts: v.statusCounts,
      quarantined: v.quarantined,
      dlq: v.dlq,
    }));
  });
}

export const readCellCounts = (store: EngineStore, scopeKey: string): readonly CellCountRecord[] => aggregateCellCounts(store, scopeKey);

export const readCellCountByType = (store: EngineStore, cellType: string, scopeKey: string): CellCountRecord =>
  aggregateCellCounts(store, scopeKey, cellType)[0] ?? { cellType, rows: 0, statusCounts: {}, quarantined: 0, dlq: 0 };

export function readAmbiguousIoCountsByResource(
  store: EngineStore,
  resourceId: string | null,
  scopeKey: string,
): Readonly<Record<string, number>> {
  const clauses = ["status = 'ambiguous'"];
  const params: SqlScalar[] = [];
  if (resourceId !== null) {
    clauses.push("resource_id = ?");
    params.push(resourceId);
  }
  const scoped = withScopeClauseCore(clauses, params, scopeKey);
  return withStoreDb(store, "ro", (db) => {
    const rows = db.all<{ resource_id: string; cnt: number }>(
      `SELECT resource_id, COUNT(*) AS cnt FROM io_outbox ${whereSqlOf(scoped.clauses)} GROUP BY resource_id`,
      scoped.params,
    );
    return fromEntries(rows.map((r) => [r.resource_id, r.cnt]));
  });
}

interface TargetCountSqlRow {
  readonly target: string;
  readonly cnt: number;
}

const groupByCell = (rows: readonly TargetCountSqlRow[]): Readonly<Record<string, number>> => {
  const acc: Record<string, number> = {};
  for (const row of rows) {
    const parsed = parseSignalTarget(row.target);
    if (parsed.kind === "cell") acc[parsed.cell_id] = (acc[parsed.cell_id] ?? 0) + row.cnt;
  }
  return acc;
};

export const readSafeRetireMetrics = (store: EngineStore): SafeRetireMetrics =>
  withStoreDb(store, "ro", (db) => ({
    queued_signals_by_cell: groupByCell(
      db.all<TargetCountSqlRow>("SELECT target, COUNT(*) AS cnt FROM signals WHERE status IN ('queued', 'leased') GROUP BY target"),
    ),
    pending_io_by_cell: groupByCell(
      db.all<TargetCountSqlRow>(
        "SELECT s.target AS target, COUNT(*) AS cnt FROM io_outbox i JOIN signals s ON s.id = i.signal_id WHERE i.status IN ('pending', 'in_flight', 'ambiguous') GROUP BY s.target",
      ),
    ),
  }));

export function renderPrometheusMetrics(metrics: EngineMetricsSnapshot): string {
  return `${[
    `# TYPE capcli_quarantined_cells gauge\ncapcli_quarantined_cells ${metrics.quarantinedCells}`,
    `# TYPE capcli_dlq_depth gauge\ncapcli_dlq_depth ${metrics.dlqDepth}`,
    `# TYPE capcli_ambiguous_io gauge\ncapcli_ambiguous_io ${metrics.ambiguousIo}`,
    `# TYPE capcli_wal_bytes gauge\ncapcli_wal_bytes ${metrics.walBytes}`,
    `# TYPE capcli_free_disk_pct gauge\ncapcli_free_disk_pct ${metrics.freeDiskPct}`,
    `# TYPE capcli_secret_leaks counter\ncapcli_secret_leaks ${metrics.secretLeaks}`,
  ].join("\n")}\n`;
}

export function renderReadonlySvcMetrics(dbPath: string): string {
  if (!fileExists(dbPath))
    failCore(
      DiagCode.E_IO_UPSTREAM,
      `svc metrics snapshot unavailable: daemon store ${dbPath} does not exist; run capcli init and capcli up`,
      "engine",
      { retryable: true, next_command: "capcli up" },
    );
  const store = openEngineStore(dbPath, { kind: "readonly" });
  try {
    return renderPrometheusMetrics(readEngineMetricsSnapshot(store));
  } finally {
    store.close();
  }
}
