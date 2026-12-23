import {
  type AdmissionEmitResult,
  DiagCode,
  type EngineStoreHandle,
  type IoReply,
  canonicalizeJcs,
  createCapcliError,
  parseJcs,
  parseSignalTarget,
  resolveTargetPartition,
} from "@capcli/protocol";
import type { DbSession } from "./driver.types.js";
import { redactVaultLiteralsCore } from "./privacy-leak.core.js";
import { parseEngineRegistryCore } from "./registry.core.js";
import { revokePermitRowInTxn } from "./sqlite-permits.wire.js";
import { bumpWriteSeq, inImmediateTxn } from "./sqlite-pool.adapter.js";
import { cachedEngineRegistryAdapter } from "./sqlite-pool.adapter.js";
import { reqSignalPriority } from "./sqlite-row.core.js";
import type { JournalInsert, SignalInsert } from "./store.types.js";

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
    readonly schemaVer: number;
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
    schema_ver: input.schemaVer,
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
