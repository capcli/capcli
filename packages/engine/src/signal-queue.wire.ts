import {
  type AdmissionEmitResult,
  DiagCode,
  type InspectCorrSignal,
  type IoReply,
  type ParsedSignalTarget,
  type RegistryJson,
  SIGNAL_PRIORITIES,
  type SchemaNode,
  canonicalizeJcs,
  deriveTurnUuid,
  failCore,
  parseJcs,
  parseSignalTarget,
  pickOneOf,
  resolvePartition,
  safeTargetCellParts,
} from "@capcli/protocol";
import { type SqlScalar, type SqliteSession, hmacSha256Hex } from "@capcli/runtime";
import type { EngineStore } from "./engine.types.js";
import { insertJournalInTxn } from "./journal.wire.js";
import { redactSecrets } from "./registry.core.js";
import type { CorrIdSqlRow, ReplySourceSqlRow, SignalInsert, SignalRow, SignalSqlRow } from "./store-rows.types.js";
import { decodeSignalRow } from "./store-schema.core.js";
import { cachedRegistry } from "./store.wire.js";
import { activeRegistryJson, bumpMutationSeq, bumpedCount, countRows, inImmediateTxn, withStoreDb } from "./store.wire.js";

function insertSignalRowInTxn(db: SqliteSession, s: SignalInsert, targetCell: string | null, partition_key: string | null): void {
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
      partition_key,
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
  input: { readonly scope_key: string; readonly target: string; readonly idempotency_key: string; readonly dedup_global: boolean },
): DedupSignalRow | null =>
  input.dedup_global
    ? db.get<DedupSignalRow>("SELECT id, corr_id, payload_ref FROM signals WHERE idempotency_key = ? LIMIT 1", [input.idempotency_key])
    : db.get<DedupSignalRow>(
        "SELECT id, corr_id, payload_ref FROM signals WHERE scope_key = ? AND target = ? AND idempotency_key = ? LIMIT 1",
        [input.scope_key, input.target, input.idempotency_key],
      );

export const readReplySourceInTxn = (db: SqliteSession, signal_id: string): ReplySourceSqlRow | null =>
  db.get<ReplySourceSqlRow>("SELECT permit_id, root_id, corr_id, priority, schema_ver, taint FROM signals WHERE id = ? LIMIT 1", [
    signal_id,
  ]);

export function replayDlqSignal(store: EngineStore, signal_id: string, dryRun: boolean, atMs: number): AdmissionEmitResult {
  const find = (db: SqliteSession): CorrIdSqlRow => {
    const row = db.get<CorrIdSqlRow>(
      "SELECT id, corr_id FROM signals WHERE status = 'dlq' AND (id = ? OR target = ?) ORDER BY deliver_at DESC LIMIT 1",
      [signal_id, signal_id],
    );
    if (row === null) failCore(DiagCode.E_CONTRACT_VIOLATION, `dlq signal not found ${signal_id}`, "caller");
    return row;
  };
  if (dryRun) {
    const row = withStoreDb(store, "ro", find);
    return { signal_id: row.id, corr_id: row.corr_id, state_modified: false, deduplicated: false };
  }
  return inImmediateTxn(store, (db) => {
    const row = find(db);
    const changes = db.run(
      "UPDATE signals SET status = 'queued', attempts = 0, leased_until = NULL, deliver_at = ? WHERE id = ? AND status = 'dlq'",
      [atMs, row.id],
    ).changes;
    if (changes !== 1) failCore(DiagCode.E_CAS_DRIFT, `dlq signal changed during replay ${row.id}`, "caller");
    bumpMutationSeq(db, "meta");
    return { signal_id: row.id, corr_id: row.corr_id, state_modified: true, deduplicated: false };
  });
}

export const cancelSignal = (store: EngineStore, cancelKey: string, scope_key: string): number => {
  return bumpedCount(
    store,
    (db) =>
      db.run("UPDATE signals SET status = 'cancelled' WHERE cancel_key = ? AND (? = '*' OR scope_key = ?) AND status = 'queued'", [
        cancelKey,
        scope_key,
        scope_key,
      ]).changes,
  );
};

export const readLeasedTurnCount = (store: EngineStore): number =>
  withStoreDb(store, "ro", (db) => countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'leased'"));

export function readSignalsByCorrScoped(store: EngineStore, corr_id: string, scope_key: string): readonly InspectCorrSignal[] {
  const scoped = scope_key !== "*";
  const sql = `SELECT id, target, status, attempts, deliver_at, leased_until FROM signals WHERE corr_id = ?${scoped ? " AND scope_key = ?" : ""} ORDER BY deliver_at ASC, id ASC`;
  const params: SqlScalar[] = scoped ? [corr_id, scope_key] : [corr_id];
  return withStoreDb(store, "ro", (db) =>
    db
      .all<{ id: string; target: string; status: string; attempts: number; deliver_at: number; leased_until: number | null }>(sql, params)
      .map((r) => ({
        signal_id: r.id,
        target: r.target,
        status: r.status,
        attempts: r.attempts,
        deliver_at: r.deliver_at,
        leased_until: r.leased_until,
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
): { readonly targetCell: string | null; readonly partition_key: string | null } => {
  let parsed: ParsedSignalTarget | null = null;
  try {
    parsed = parseSignalTarget(s.target);
  } catch {
    parsed = null;
  }
  const targetCell = s.target_cell ?? (parsed?.kind === "cell" ? parsed.cell_id : null);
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
          concurrency?.mode === "partitioned" && !(parsed?.kind === "cell" && parsed.partition_key !== undefined)
            ? parseJcs(s.payload_ref)
            : undefined,
      },
      "insert",
    );
    return { targetCell: resolved.cell_id, partition_key: resolved.partition_key };
  } catch {
    return { targetCell, partition_key: null };
  }
};

export function insertSignalInTxn(store: EngineStore, db: SqliteSession, s: SignalInsert): void {
  const derived = deriveInsertPartition(store, db, s);
  insertSignalRowInTxn(db, s, derived.targetCell, derived.partition_key);
}

interface EnqueueReplyInput {
  readonly store: EngineStore;
  readonly db: SqliteSession;
  readonly outboxId: string;
  readonly scope_key: string;
  readonly replyTo: string;
  readonly signal_id: string;
  readonly reply: IoReply;
  readonly dedupPrefix: string;
  readonly nowMs: number;
  readonly priorityOverride?: SignalInsert["priority"] | undefined;
}

export function enqueueReplyInTxn(input: EnqueueReplyInput): void {
  const { store, db, outboxId, scope_key, replyTo, signal_id, reply, dedupPrefix, nowMs, priorityOverride } = input;
  const src = readReplySourceInTxn(db, signal_id);
  const srcPriority = src !== null ? pickOneOf(SIGNAL_PRIORITIES, src.priority) : undefined;
  if (src !== null && priorityOverride === undefined && srcPriority === undefined)
    failCore(DiagCode.E_SCHEMA_DRIFT, `corrupt signal priority ${src.priority}`, "engine");
  insertSignalInTxn(store, db, {
    id: `${dedupPrefix}_${outboxId}`,
    partition_key: null,
    target: replyTo,
    target_cell: null,
    payload_ref: canonicalizeJcs(reply),
    permit_id: src?.permit_id ?? "",
    root_id: src?.root_id ?? "",
    scope_key: scope_key,
    corr_id: src?.corr_id ?? outboxId,
    causation_id: signal_id,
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

export const cancelAwaitTimeoutsInTxn = (db: SqliteSession, signal_id: string): void => {
  db.run("UPDATE signals SET status = 'cancelled' WHERE causation_id = ? AND cancel_key IS NOT NULL AND status = 'queued'", [signal_id]);
};

export const cancelQueuedSignalsForPermitInTxn = (db: SqliteSession, permit_id: string): void => {
  db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE (permit_id = ? OR root_id = ?) AND status = 'queued'", [
    permit_id,
    permit_id,
  ]);
};

const reclaimLeasedSignalInTxn = (db: SqliteSession, signal_id: string): boolean =>
  db.run("UPDATE signals SET status = 'queued', leased_until = NULL WHERE id = ? AND status = 'leased'", [signal_id]).changes === 1;

export const dlqPoisonSignalInTxn = (db: SqliteSession, signal_id: string, audit_meta_json: string): number =>
  db.run("UPDATE signals SET status = 'dlq', attempts = attempts + 1, audit_meta_json = ? WHERE id = ? AND status = 'queued'", [
    audit_meta_json,
    signal_id,
  ]).changes;

export const leaseSignalInTxn = (
  db: SqliteSession,
  signal_id: string,
  leaseUntil: number,
  partition_key: string | null,
  nowMs: number,
): boolean =>
  db.run(
    "UPDATE signals SET status = 'leased', leased_until = ?, attempts = attempts + 1, partition_key = ? WHERE id = ? AND status = 'queued' AND deliver_at <= ?",
    [leaseUntil, partition_key, signal_id, nowMs],
  ).changes === 1;

const reclaimSchemaOf = (registry: RegistryJson | null, sig: SignalRow): SchemaNode | null => {
  const parsed = parseSignalTarget(sig.target);
  if (parsed.kind === "cell") return registry?.cells[parsed.cell_id]?.messages[parsed.msg_name]?.schema ?? null;
  if (parsed.kind === "topic" && sig.target_cell !== null) return registry?.cells[sig.target_cell]?.subscribes[sig.target]?.schema ?? null;
  return null;
};

export const reclaimSignalsInTxn = (
  db: SqliteSession,
  nowMs: number,
  leaseReclaimCode: string,
  registry: RegistryJson | null,
  deadEpoch = false,
): number => {
  let reclaimed = 0;
  const sql = deadEpoch
    ? "SELECT * FROM signals WHERE status = 'leased'"
    : "SELECT * FROM signals WHERE status = 'leased' AND leased_until IS NOT NULL AND leased_until <= ?";
  for (const raw of db.all<SignalSqlRow>(sql, deadEpoch ? [] : [nowMs])) {
    const sig = decodeSignalRow(raw);
    if (!reclaimLeasedSignalInTxn(db, sig.id)) continue;
    reclaimed += 1;
    const { cell_type, partition_key } = safeTargetCellParts(sig.target, sig.target_cell);
    const schema = reclaimSchemaOf(registry, sig);
    const input_json = schema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), schema)) : sig.payload_ref;
    insertJournalInTxn(db, {
      turn_id: deriveTurnUuid(sig.permit_id, sig.id, sig.attempts, hmacSha256Hex),
      signal_id: sig.id,
      corr_id: sig.corr_id,
      target: sig.target,
      cell_type: cell_type,
      partition_key: partition_key,
      scope_key: sig.scope_key,
      permit_id: sig.permit_id,
      audit_meta_json: sig.audit_meta_json,
      input_json: input_json,
      pre_state_json: null,
      prefetched_json: null,
      ctx_ts: nowMs,
      outcome: "cell_fault",
      duration_ms: 0,
      attempts: sig.attempts,
      budget_spent: 1,
      error_code: leaseReclaimCode,
      state_diff_json: null,
      effects_json: "[]",
      logs_json: canonicalizeJcs([`lease expired and reclaimed for ${sig.target}`]),
      ingest_ts: nowMs,
    });
  }
  return reclaimed;
};

export function reclaimDeadEpochLeases(store: EngineStore, prevHeartbeatTs: number, atMs: number): number {
  if (prevHeartbeatTs <= 0 || atMs - prevHeartbeatTs < 3_000) return 0;
  return bumpedCount(store, (db) => {
    const registry = cachedRegistry(store, activeRegistryJson(db));
    return reclaimSignalsInTxn(db, atMs, DiagCode.E_LEASE_RECLAIMED, registry, true);
  });
}
