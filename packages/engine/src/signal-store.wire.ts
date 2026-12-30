import type { AdmissionEmitResult, IoReply, RegistryJson, SignalRecord, SqlScalar } from "@capcli/protocol";
import {
  DiagCode,
  SIGNAL_PRIORITIES,
  canonicalizeJcs,
  createCapcliError,
  parseJcs,
  parseSignalTarget,
  pickOneOf,
  resolvePartition,
} from "@capcli/protocol";
import type { SqliteSession } from "@capcli/runtime";
import { cachedRegistry } from "./registry.core.js";
import { assertMirrorSyncVerifiableSync } from "./store-policy.core.js";
import type { CorrIdSqlRow, CorrSignalRecord, EngineStore, SignalInsert } from "./store.types.js";

function insertSignalRowInTxn(db: SqliteSession, s: SignalInsert, targetCell: string | null, partitionKey: string | null): void {
  db.run(
    "INSERT OR IGNORE INTO signals (id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, cancel_key, deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json, partition_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      s.id,
      s.target,
      targetCell,
      s.payload_ref,
      s.permit_id,
      s.root_id,
      s.scope_key,
      s.corr_id,
      s.causation_id,
      s.cancel_key,
      s.deliver_at,
      s.idempotency_key,
      s.priority,
      s.schema_ver,
      s.precondition_json,
      s.taint,
      s.attempts ?? 0,
      s.leased_until ?? null,
      s.status,
      s.audit_meta_json,
      partitionKey,
    ],
  );
}

interface DedupSignalRow {
  readonly id: string;
  readonly corr_id: string;
  readonly payload_ref: string;
}

export const findDedupSignalInTxn = (
  db: SqliteSession,
  input: { readonly scopeKey: string; readonly target: string; readonly idempotencyKey: string; readonly dedupGlobal: boolean },
): DedupSignalRow | null =>
  input.dedupGlobal
    ? db.get<DedupSignalRow>("SELECT id, corr_id, payload_ref FROM signals WHERE idempotency_key = ? LIMIT 1", [input.idempotencyKey])
    : db.get<DedupSignalRow>(
        "SELECT id, corr_id, payload_ref FROM signals WHERE scope_key = ? AND target = ? AND idempotency_key = ? LIMIT 1",
        [input.scopeKey, input.target, input.idempotencyKey],
      );

type ReplySourceRow = Omit<
  Pick<SignalRecord, "permit_id" | "root_id" | "corr_id" | "priority" | "schema_ver" | "taint">,
  "priority" | "taint"
> & { readonly priority: string; readonly taint: string };

export const readReplySourceInTxn = (db: SqliteSession, signalId: string): ReplySourceRow | null =>
  db.get<ReplySourceRow>("SELECT permit_id, root_id, corr_id, priority, schema_ver, taint FROM signals WHERE id = ? LIMIT 1", [signalId]);

export function replayDlqSignal(store: EngineStore, signalId: string, dryRun: boolean, atMs: number): AdmissionEmitResult {
  if (!dryRun) assertMirrorSyncVerifiableSync(store);
  const find = (db: SqliteSession): CorrIdSqlRow => {
    const row = db.get<CorrIdSqlRow>(
      "SELECT id, corr_id FROM signals WHERE status = 'dlq' AND (id = ? OR target = ?) ORDER BY deliver_at DESC LIMIT 1",
      [signalId, signalId],
    );
    if (row === null)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `dlq signal not found ${signalId}`, culprit: "caller" });
    return row;
  };
  if (dryRun) {
    const row = store.txn.withDb("ro", find);
    return { signal_id: row.id, corr_id: row.corr_id, state_modified: false, deduplicated: false };
  }
  return store.txn.inImmediate((db) => {
    const row = find(db);
    const changes = db.run(
      "UPDATE signals SET status = 'queued', attempts = 0, leased_until = NULL, deliver_at = ? WHERE id = ? AND status = 'dlq'",
      [atMs, row.id],
    ).changes;
    if (changes !== 1)
      throw createCapcliError({ code: DiagCode.E_CAS_DRIFT, remedy: `dlq signal changed during replay ${row.id}`, culprit: "caller" });
    store.txn.bumpSeq(db, "meta");
    return { signal_id: row.id, corr_id: row.corr_id, state_modified: true, deduplicated: false };
  });
}

export const cancelSignal = (store: EngineStore, cancelKey: string, scopeKey: string): number => {
  assertMirrorSyncVerifiableSync(store);
  return store.txn.bumpedCount(
    (db) =>
      db.run("UPDATE signals SET status = 'cancelled' WHERE cancel_key = ? AND (? = '*' OR scope_key = ?) AND status = 'queued'", [
        cancelKey,
        scopeKey,
        scopeKey,
      ]).changes,
  );
};

export const readLeasedTurnCount = (store: EngineStore): number =>
  store.txn.withDb("ro", (db) => store.txn.countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'leased'"));

export function readSignalsByCorrScoped(store: EngineStore, corrId: string, scopeKey: string): readonly CorrSignalRecord[] {
  const scoped = scopeKey !== "*";
  const sql = `SELECT id, target, status, attempts, deliver_at, leased_until FROM signals WHERE corr_id = ?${scoped ? " AND scope_key = ?" : ""} ORDER BY deliver_at ASC, id ASC`;
  const params: SqlScalar[] = scoped ? [corrId, scopeKey] : [corrId];
  return store.txn.withDb("ro", (db) =>
    db
      .all<{ id: string; target: string; status: string; attempts: number; deliver_at: number; leased_until: number | null }>(sql, params)
      .map((r) => ({
        signalId: r.id,
        target: r.target,
        status: r.status,
        attempts: r.attempts,
        deliverAt: r.deliver_at,
        leasedUntil: r.leased_until,
      })),
  );
}

const registryConcurrency = (store: EngineStore, db: SqliteSession, cellId: string) => {
  const row = db.get<{ active_bundle_sha: string | null; registry_json: string | null }>(
    "SELECT m.active_bundle_sha AS active_bundle_sha, b.registry_json AS registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
  );
  if (row === null || row.registry_json === null) return undefined;
  const registry = cachedRegistry(store, row.registry_json, row.active_bundle_sha);
  return registry?.cells[cellId]?.concurrency;
};
const deriveInsertPartition = (
  store: EngineStore,
  db: SqliteSession,
  s: SignalInsert,
): { readonly targetCell: string | null; readonly partitionKey: string | null } => {
  let parsed: ReturnType<typeof parseSignalTarget> | null = null;
  try {
    parsed = parseSignalTarget(s.target);
  } catch {
    parsed = null;
  }
  const targetCell = s.target_cell ?? (parsed?.kind === "cell" ? parsed.cellId : null);
  try {
    const concurrency =
      (s.partition_key !== undefined && s.partition_key !== null) || targetCell === null
        ? undefined
        : registryConcurrency(store, db, targetCell);
    const resolved = resolvePartition(
      {
        parsed: parsed ?? undefined,
        target_cell: s.target_cell,
        stored: s.partition_key,
        concurrency,
        payload:
          concurrency?.mode === "partitioned" && !(parsed?.kind === "cell" && parsed.partitionKey !== undefined)
            ? parseJcs(s.payload_ref)
            : undefined,
      },
      "insert",
    );
    return { targetCell: resolved.cell_id, partitionKey: resolved.partition_key };
  } catch {
    return { targetCell, partitionKey: null };
  }
};

export function insertSignalInTxn(store: EngineStore, db: SqliteSession, s: SignalInsert): void {
  const derived = deriveInsertPartition(store, db, s);
  insertSignalRowInTxn(db, s, derived.targetCell, derived.partitionKey);
}

interface EnqueueReplyInput {
  readonly store: EngineStore;
  readonly db: SqliteSession;
  readonly outboxId: string;
  readonly scopeKey: string;
  readonly replyTo: string;
  readonly signalId: string;
  readonly reply: IoReply;
  readonly dedupPrefix: string;
  readonly nowMs: number;
  readonly priorityOverride?: SignalInsert["priority"] | undefined;
}

export function enqueueReplyInTxn(input: EnqueueReplyInput): void {
  const { store, db, outboxId, scopeKey, replyTo, signalId, reply, dedupPrefix, nowMs, priorityOverride } = input;
  const src = readReplySourceInTxn(db, signalId);
  const srcPriority = src !== null ? pickOneOf(SIGNAL_PRIORITIES, src.priority) : undefined;
  if (src !== null && priorityOverride === undefined && srcPriority === undefined)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `corrupt signal priority ${src.priority}`, culprit: "engine" });
  insertSignalInTxn(store, db, {
    id: `${dedupPrefix}_${outboxId}`,
    partition_key: null,
    target: replyTo,
    target_cell: null,
    payload_ref: canonicalizeJcs(reply),
    permit_id: src?.permit_id ?? "",
    root_id: src?.root_id ?? "",
    scope_key: scopeKey,
    corr_id: src?.corr_id ?? outboxId,
    causation_id: signalId,
    cancel_key: null,
    deliver_at: nowMs,
    idempotency_key: `${dedupPrefix}:${outboxId}`,
    priority: priorityOverride ?? srcPriority ?? "WORK",
    schema_ver: src?.schema_ver ?? 1,
    precondition_json: null,
    taint: src?.taint === "clean" ? "clean" : "untrusted",
    status: "queued",
    audit_meta_json: null,
  });
}

export const CELL_ROW_SQL =
  "SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1";
const EPOCH_SQL = "SELECT state_epoch FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? LIMIT 1";
export const readLiveEpochInTxn = (db: SqliteSession, cell: string, scope: string, pk: string): number =>
  cell.length === 0 ? 0 : (db.get<{ state_epoch: number }>(EPOCH_SQL, [cell, scope, pk])?.state_epoch ?? 0);
export type TargetCellPart = { readonly cellId: string; readonly pk: string };
export const resolveSignalCellPart = (
  target: string,
  tc: string | null,
  reg: RegistryJson | null,
  payload?: string,
  stored?: string | null,
): TargetCellPart | null => {
  if (target.startsWith("io.")) return null;
  const parsed = parseSignalTarget(target);
  const cellId = tc ?? (parsed.kind === "cell" ? parsed.cellId : null);
  const concurrency = cellId === null ? undefined : reg?.cells[cellId]?.concurrency;
  const needsPayload =
    payload !== undefined &&
    !stored &&
    concurrency?.mode === "partitioned" &&
    !(parsed.kind === "cell" && parsed.partitionKey !== undefined);
  const resolved = resolvePartition(
    {
      parsed,
      target_cell: tc,
      stored,
      concurrency,
      payload: needsPayload ? parseJcs(payload) : undefined,
    },
    "claim",
  );
  return resolved.cell_id === null || resolved.partition_key === null ? null : { cellId: resolved.cell_id, pk: resolved.partition_key };
};

export const cancelAwaitTimeoutsInTxn = (db: SqliteSession, signalId: string): void => {
  db.run("UPDATE signals SET status = 'cancelled' WHERE causation_id = ? AND cancel_key IS NOT NULL AND status = 'queued'", [signalId]);
};

export const cancelQueuedSignalsForPermitInTxn = (db: SqliteSession, permitId: string): void => {
  db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE (permit_id = ? OR root_id = ?) AND status = 'queued'", [
    permitId,
    permitId,
  ]);
};

export const reclaimLeasedSignalInTxn = (db: SqliteSession, signalId: string): boolean =>
  db.run("UPDATE signals SET status = 'queued', leased_until = NULL WHERE id = ? AND status = 'leased'", [signalId]).changes === 1;

export const dlqPoisonSignalInTxn = (db: SqliteSession, signalId: string, auditMetaJson: string): number =>
  db.run("UPDATE signals SET status = 'dlq', attempts = attempts + 1, audit_meta_json = ? WHERE id = ? AND status = 'queued'", [
    auditMetaJson,
    signalId,
  ]).changes;

export const leaseSignalInTxn = (
  db: SqliteSession,
  signalId: string,
  leaseUntil: number,
  partitionKey: string | null,
  nowMs: number,
): boolean =>
  db.run(
    "UPDATE signals SET status = 'leased', leased_until = ?, attempts = attempts + 1, partition_key = ? WHERE id = ? AND status = 'queued' AND deliver_at <= ?",
    [leaseUntil, partitionKey, signalId, nowMs],
  ).changes === 1;
