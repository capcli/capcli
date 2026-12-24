import {
  type AdmissionEmitResult,
  DiagCode,
  type EngineStoreHandle,
  type IoReply,
  type SchemaNode,
  canonicalizeJcs,
  createCapcliError,
  deriveTurnUuid,
  parseJcs,
  parseSignalTarget,
  resolveTargetPartition,
  safeTargetCellParts,
} from "@capcli/protocol";
import type { InspectCorrSignal, SqlScalar } from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import { nowMs } from "@capcli/runtime";
import type { DbSession, EngineRegistry } from "./driver.types.js";
import { parseEngineRegistryCore } from "./registry.core.js";
import { redactSecrets, redactVaultLiteralsCore } from "./secret-leak.core.js";
import { revokePermitRowInTxn } from "./sqlite-permits.wire.js";
import {
  activeRegistryJson,
  bumpWriteSeq,
  cachedEngineRegistryAdapter,
  cachedEngineRegistryJsonAdapter,
  countRows,
  inImmediateTxn,
  withEngineDb,
} from "./sqlite-pool.adapter.js";
import { decodeSignalRow, reqSignalPriority } from "./sqlite-row.core.js";
import type { CorrIdSqlRow, JournalInsert, SignalInsert, SignalSqlRow } from "./store.types.js";

const BLOB_REF_RE = /"blob:\/\/([0-9a-f]{64})"/g;
const extractBlobShas = (jsonText: string): readonly string[] => {
  const shas: string[] = [];
  for (const m of jsonText.matchAll(BLOB_REF_RE)) if (m[1] !== undefined) shas.push(m[1]);
  return [...new Set(shas)];
};

export const detachSignalBlobs = (db: DbSession, scopeKey: string, signalId: string): void => {
  db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = 'signal' AND ref_id = ?", [scopeKey, signalId]);
};

const registryConcurrency = (store: EngineStoreHandle, db: DbSession, cellId: string) => {
  const row = db.get<{ active_bundle_sha: string | null; registry_json: string | null }>(
    "SELECT m.active_bundle_sha AS active_bundle_sha, b.registry_json AS registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
  );
  if (row === null || row.registry_json === null) return undefined;
  const registry =
    row.active_bundle_sha === null
      ? parseEngineRegistryCore(row.registry_json)
      : cachedEngineRegistryAdapter(store, row.active_bundle_sha, () => parseEngineRegistryCore(row.registry_json ?? ""));
  return registry.cells[cellId]?.concurrency;
};
const deriveInsertPartition = (
  store: EngineStoreHandle,
  db: DbSession,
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
    const resolved = resolveTargetPartition({
      policy: "insert",
      parsed: parsed ?? undefined,
      targetCell: s.target_cell,
      stored: s.partition_key,
      concurrency: () => (targetCell === null ? undefined : registryConcurrency(store, db, targetCell)),
      payload: () => parseJcs(s.payload_ref),
    });
    return { targetCell: resolved.cellId, partitionKey: resolved.partitionKey };
  } catch {
    return { targetCell, partitionKey: null };
  }
};

export function insertSignalInTxn(store: EngineStoreHandle, db: DbSession, s: SignalInsert): void {
  const derived = deriveInsertPartition(store, db, s);
  db.run(
    "INSERT OR IGNORE INTO signals (id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, cancel_key, deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json, partition_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      s.id,
      s.target,
      derived.targetCell,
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
      s.audit_meta_json ?? null,
      derived.partitionKey,
    ],
  );
}

export function insertJournalInTxn(db: DbSession, row: JournalInsert, vaultLiterals: readonly string[] = []): void {
  const redact = (text: string | null): string | null =>
    text === null || vaultLiterals.length === 0 ? text : redactVaultLiteralsCore(text, vaultLiterals).text;
  db.run(
    "INSERT OR IGNORE INTO journal (turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json, prefetched_json, ctx_ts, outcome, duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      redact(row.turn_id),
      redact(row.signal_id),
      redact(row.corr_id),
      redact(row.target),
      redact(row.cell_type),
      redact(row.partition_key),
      redact(row.scope_key),
      row.permit_id,
      redact(row.audit_meta_json),
      redact(row.input_json),
      redact(row.pre_state_json),
      redact(row.prefetched_json),
      row.ctx_ts,
      row.outcome,
      row.duration_ms,
      row.attempts,
      row.budget_spent,
      row.error_code,
      redact(row.state_diff_json),
      redact(row.effects_json),
      redact(row.logs_json),
      row.ingest_ts,
    ],
  );
}

interface EnqueueReplyInput {
  readonly store: EngineStoreHandle;
  readonly db: DbSession;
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
  const src = db.get<{ permit_id: string; root_id: string; corr_id: string; priority: string; schema_ver: number; taint: string }>(
    "SELECT permit_id, root_id, corr_id, priority, schema_ver, taint FROM signals WHERE id = ? LIMIT 1",
    [signalId],
  );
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
    priority: priorityOverride ?? (src !== null ? reqSignalPriority(src.priority) : "WORK"),
    schema_ver: src?.schema_ver ?? 1,
    precondition_json: null,
    taint: src?.taint === "clean" ? "clean" : "untrusted",
    status: "queued",
    audit_meta_json: null,
  });
}

export function insertAdmittedSignalInTxn(
  store: EngineStoreHandle,
  db: DbSession,
  input: {
    readonly signalId: string;
    readonly permitId: string;
    readonly rootId: string;
    readonly scopeKey: string;
    readonly corrId: string;
    readonly resolvedTarget: string;
    readonly auditPayloadJson: string;
    readonly idempotencyKey: string;
    readonly dedupGlobal?: boolean | undefined;
    readonly priority: SignalInsert["priority"];
    readonly schema_ver: number;
    readonly preconditionJson: string | null;
    readonly taint: "clean" | "untrusted";
    readonly auditMetaJson: string | null;
  },
  nowMs: number,
): AdmissionEmitResult {
  const dup =
    input.dedupGlobal === true
      ? db.get<{ id: string; corr_id: string; payload_ref: string }>(
          "SELECT id, corr_id, payload_ref FROM signals WHERE idempotency_key = ? LIMIT 1",
          [input.idempotencyKey],
        )
      : db.get<{ id: string; corr_id: string; payload_ref: string }>(
          "SELECT id, corr_id, payload_ref FROM signals WHERE scope_key = ? AND target = ? AND idempotency_key = ? LIMIT 1",
          [input.scopeKey, input.resolvedTarget, input.idempotencyKey],
        );
  if (dup !== null) {
    if (input.dedupGlobal !== true && canonicalizeJcs(parseJcs(dup.payload_ref)) !== canonicalizeJcs(parseJcs(input.auditPayloadJson)))
      throw createCapcliError({
        code: DiagCode.E_CAS_DRIFT,
        remedy: `dedup key reused with a different payload for ${input.resolvedTarget}; original signal ${dup.id} stands, use a new --dedup-key for changed terms`,
        culprit: "caller",
      });
    return { signal_id: dup.id, corr_id: dup.corr_id, state_modified: false, deduplicated: true };
  }
  insertSignalInTxn(store, db, {
    id: input.signalId,
    target: input.resolvedTarget,
    target_cell: null,
    partition_key: null,
    payload_ref: input.auditPayloadJson,
    permit_id: input.permitId,
    root_id: input.rootId,
    scope_key: input.scopeKey,
    corr_id: input.corrId,
    causation_id: null,
    cancel_key: null,
    deliver_at: nowMs,
    idempotency_key: input.idempotencyKey,
    priority: input.priority,
    schema_ver: input.schema_ver,
    precondition_json: input.preconditionJson,
    taint: input.taint,
    status: "queued",
    audit_meta_json: input.auditMetaJson,
  });
  for (const sha of extractBlobShas(input.auditPayloadJson)) {
    db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, 'signal', ?)", [
      sha,
      input.scopeKey,
      input.signalId,
    ]);
  }
  bumpWriteSeq(db);
  return { signal_id: input.signalId, corr_id: input.corrId, state_modified: true, deduplicated: false };
}

export function insertDeniedJournal(store: EngineStoreHandle, row: JournalInsert, revokePermitId: string | null = null, nowMs = 0): void {
  inImmediateTxn(store, (db) => {
    insertJournalInTxn(db, row);
    if (revokePermitId !== null) revokePermitRowInTxn(db, revokePermitId, nowMs);
    bumpWriteSeq(db);
  });
}

const reclaimSchemaOf = (registry: EngineRegistry | null, sig: ReturnType<typeof decodeSignalRow>): SchemaNode | null => {
  const parsed = parseSignalTarget(sig.target);
  if (parsed.kind === "cell") return registry?.cells[parsed.cellId]?.messages[parsed.msgName]?.schema ?? null;
  if (parsed.kind === "topic" && sig.target_cell !== null) return registry?.cells[sig.target_cell]?.subscribes[sig.target]?.schema ?? null;
  return null;
};

const reclaimSignalsInTxn = (
  db: DbSession,
  nowMs: number,
  leaseReclaimCode: string,
  registry: EngineRegistry | null,
  deadEpoch = false,
): number => {
  let reclaimed = 0;
  const sql = deadEpoch
    ? "SELECT * FROM signals WHERE status = 'leased'"
    : "SELECT * FROM signals WHERE status = 'leased' AND leased_until IS NOT NULL AND leased_until <= ?";
  for (const raw of db.all<SignalSqlRow>(sql, deadEpoch ? [] : [nowMs])) {
    const sig = decodeSignalRow(raw);
    if (db.run("UPDATE signals SET status = 'queued', leased_until = NULL WHERE id = ? AND status = 'leased'", [sig.id]).changes !== 1)
      continue;
    reclaimed += 1;
    const { cellType, partitionKey } = safeTargetCellParts(sig.target, sig.target_cell);
    const schema = reclaimSchemaOf(registry, sig);
    const inputJson = schema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), schema)) : sig.payload_ref;
    insertJournalInTxn(db, {
      turn_id: deriveTurnUuid(sig.permit_id, sig.id, sig.attempts, sha256Hex),
      signal_id: sig.id,
      corr_id: sig.corr_id,
      target: sig.target,
      cell_type: cellType,
      partition_key: partitionKey,
      scope_key: sig.scope_key,
      permit_id: sig.permit_id,
      audit_meta_json: sig.audit_meta_json,
      input_json: inputJson,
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

const reclaimStuckIoInTxn = (db: DbSession, nowMs: number, registry: ReturnType<typeof parseEngineRegistryCore> | null): number => {
  let reclaimed = 0;
  for (const row of db.all<{ id: string; resource_id: string; op: string }>(
    "SELECT id, resource_id, op FROM io_outbox WHERE status = 'in_flight' AND leased_until IS NOT NULL AND leased_until <= ?",
    [nowMs],
  )) {
    const delivery = registry?.resources[row.resource_id]?.operations[row.op]?.delivery;
    reclaimed +=
      delivery === "at_most_once"
        ? db.run("UPDATE io_outbox SET status = 'ambiguous', error_code = 'E_IO_AMBIGUOUS', leased_until = NULL WHERE id = ?", [row.id])
            .changes
        : db.run("UPDATE io_outbox SET status = 'pending', leased_until = NULL WHERE id = ?", [row.id]).changes;
  }
  return reclaimed;
};

export function reclaimDeadEpochLeasesDb(store: EngineStoreHandle, nowMs: number, prevHeartbeatTs: number): number {
  if (prevHeartbeatTs <= 0 || nowMs - prevHeartbeatTs < 3_000) return 0;
  return inImmediateTxn(store, (db) => {
    const registry = cachedEngineRegistryJsonAdapter(store, activeRegistryJson(db));
    const reclaimed = reclaimSignalsInTxn(db, nowMs, DiagCode.E_LEASE_RECLAIMED, registry, true);
    if (reclaimed > 0) bumpWriteSeq(db);
    return reclaimed;
  });
}

export function reclaimExpiredLeasesDb(store: EngineStoreHandle, nowMs: number, leaseReclaimCode: string): number {
  return inImmediateTxn(store, (db) => {
    const registry = cachedEngineRegistryJsonAdapter(store, activeRegistryJson(db));
    const reclaimed = reclaimSignalsInTxn(db, nowMs, leaseReclaimCode, registry) + reclaimStuckIoInTxn(db, nowMs, registry);
    if (reclaimed > 0) bumpWriteSeq(db);
    return reclaimed;
  });
}

export function replayDlqSignalDb(store: EngineStoreHandle, signalId: string, dryRun: boolean, nowMs: number): AdmissionEmitResult {
  return inImmediateTxn(store, (db) => {
    const row = db.get<CorrIdSqlRow>(
      "SELECT id, corr_id FROM signals WHERE status = 'dlq' AND (id = ? OR target = ?) ORDER BY deliver_at DESC LIMIT 1",
      [signalId, signalId],
    );
    if (row === null)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `dlq signal not found ${signalId}`, culprit: "caller" });
    if (!dryRun) {
      db.run("UPDATE signals SET status = 'queued', attempts = 0, leased_until = NULL, deliver_at = ? WHERE id = ? AND status = 'dlq'", [
        nowMs,
        row.id,
      ]);
      bumpWriteSeq(db);
    }
    return { signal_id: row.id, corr_id: row.corr_id, state_modified: !dryRun, deduplicated: false };
  });
}

export const cancelSignal = (store: EngineStoreHandle, cancelKey: string, scopeKey: string): number =>
  inImmediateTxn(
    store,
    (db) =>
      db.run("UPDATE signals SET status = 'cancelled' WHERE cancel_key = ? AND (? = '*' OR scope_key = ?) AND status = 'queued'", [
        cancelKey,
        scopeKey,
        scopeKey,
      ]).changes,
  );

export const readLeasedTurnCount = (store: EngineStoreHandle): number =>
  withEngineDb(store, "ro", (db) => countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'leased'"));

export type CorrSignalRow = InspectCorrSignal;
export function readSignalsByCorrScoped(store: EngineStoreHandle, corrId: string, scopeKey: string): readonly CorrSignalRow[] {
  const scoped = scopeKey !== "*";
  const sql = `SELECT id AS signal_id, target, status, attempts, deliver_at, leased_until, deliver_at AS created_at FROM signals WHERE corr_id = ?${scoped ? " AND scope_key = ?" : ""} ORDER BY deliver_at ASC, id ASC`;
  const params: SqlScalar[] = scoped ? [corrId, scopeKey] : [corrId];
  return withEngineDb(store, "ro", (db) => db.all<CorrSignalRow>(sql, params));
}

export const reclaimExpiredLeases = (store: EngineStoreHandle, atMs?: number): number =>
  reclaimExpiredLeasesDb(store, atMs ?? nowMs(), DiagCode.E_LEASE_RECLAIMED);

export const reclaimDeadEpochLeases = (store: EngineStoreHandle, prevHeartbeatTs: number, atMs?: number): number =>
  reclaimDeadEpochLeasesDb(store, atMs ?? nowMs(), prevHeartbeatTs);

export const replayDlqSignal = (store: EngineStoreHandle, signalId: string, dryRun: boolean): AdmissionEmitResult =>
  replayDlqSignalDb(store, signalId, dryRun, nowMs());
