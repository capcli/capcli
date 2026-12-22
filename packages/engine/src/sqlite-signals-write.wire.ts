import {
  type AdmissionEmitResult,
  type EngineStoreHandle,
  type IoReply,
  canonicalizeJcs,
  createCapcliError,
  extractPartitionKeyFromPayload,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import { parseEngineRegistryCore } from "./registry.core.js";
import { bumpWriteSeq, inImmediateTxn } from "./sqlite-pool.adapter.js";
import { cachedEngineRegistryAdapter } from "./sqlite-pool.adapter.js";
import { reqSignalPriority } from "./sqlite-row.core.js";
import type { DbSession } from "./sqlite-row.types.js";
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

const registryConcurrency = (db: DbSession, cellId: string) => {
  const row = db.get<{ active_bundle_sha: string | null; registry_json: string | null }>(
    "SELECT m.active_bundle_sha AS active_bundle_sha, b.registry_json AS registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
  );
  if (row === null || row.registry_json === null) return undefined;
  const registry =
    row.active_bundle_sha === null
      ? parseEngineRegistryCore(row.registry_json)
      : cachedEngineRegistryAdapter(row.active_bundle_sha, () => parseEngineRegistryCore(row.registry_json ?? ""));
  return registry.cells[cellId]?.concurrency;
};
const registryPartitionKey = (db: DbSession, targetCell: string, payloadRef: string): string | null => {
  try {
    const conc = registryConcurrency(db, targetCell);
    if (conc === undefined) return null;
    if (conc.mode === "singleton" || conc.mode === "stateless") return `_${conc.mode}`;
    const payload = parseJcs(payloadRef);
    return isJcsObject(payload) ? (extractPartitionKeyFromPayload(conc, payload) ?? null) : null;
  } catch {
    return null;
  }
};
const deriveInsertPartition = (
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
  if (s.partition_key !== undefined && s.partition_key !== null) return { targetCell, partitionKey: s.partition_key };
  if (parsed?.kind === "cell" && parsed.partitionKey !== undefined) return { targetCell, partitionKey: parsed.partitionKey };
  return { targetCell, partitionKey: targetCell === null ? null : registryPartitionKey(db, targetCell, s.payload_ref) };
};

export function insertSignalInTxn(db: DbSession, s: SignalInsert): void {
  const derived = deriveInsertPartition(db, s);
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

export function insertJournalInTxn(db: DbSession, row: JournalInsert): void {
  db.run(
    "INSERT OR IGNORE INTO journal (turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json, prefetched_json, ctx_ts, outcome, duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
    ],
  );
}

export function enqueueReplyInTxn(
  db: DbSession,
  outboxId: string,
  scopeKey: string,
  replyTo: string,
  signalId: string,
  reply: IoReply,
  dedupPrefix: string,
  nowMs: number,
  priorityOverride?: SignalInsert["priority"],
): void {
  const src = db.get<{ permit_id: string; root_id: string; corr_id: string; priority: string; schema_ver: number; taint: string }>(
    "SELECT permit_id, root_id, corr_id, priority, schema_ver, taint FROM signals WHERE id = ? LIMIT 1",
    [signalId],
  );
  insertSignalInTxn(db, {
    id: `${dedupPrefix}_${outboxId}`,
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
    readonly priority: SignalInsert["priority"];
    readonly schemaVer: number;
    readonly preconditionJson: string | null;
    readonly taint: "clean" | "untrusted";
    readonly auditMetaJson: string | null;
  },
  nowMs: number,
): AdmissionEmitResult {
  const dup = db.get<{ id: string; corr_id: string; payload_ref: string }>(
    "SELECT id, corr_id, payload_ref FROM signals WHERE scope_key = ? AND target = ? AND idempotency_key = ? LIMIT 1",
    [input.scopeKey, input.resolvedTarget, input.idempotencyKey],
  );
  if (dup !== null) {
    if (canonicalizeJcs(parseJcs(dup.payload_ref)) !== canonicalizeJcs(parseJcs(input.auditPayloadJson)))
      throw createCapcliError(
        "E_CAS_DRIFT",
        `dedup key reused with a different payload for ${input.resolvedTarget}; original signal ${dup.id} stands, use a new --dedup-key for changed terms`,
        "caller",
      );
    return { signal_id: dup.id, corr_id: dup.corr_id, state_modified: false, deduplicated: true };
  }
  insertSignalInTxn(db, {
    id: input.signalId,
    target: input.resolvedTarget,
    target_cell: null,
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

export function insertDeniedJournal(store: EngineStoreHandle, row: JournalInsert): void {
  inImmediateTxn(store, (db) => {
    insertJournalInTxn(db, row);
    bumpWriteSeq(db);
  });
}
