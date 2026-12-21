import {
  type AdmissionEmitResult,
  type EngineStoreHandle,
  JOURNAL_OUTCOMES,
  type SchemaNode,
  type WaitStatus,
  canonicalizeJcs,
  createCapcliError,
  deriveTurnUuidCore,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import { sha256HexAdapter } from "./crypto.adapter";
import { safeParseTargetCellPartsCore } from "./dispatch-admission.core";
import { redactSecrets } from "./privacy.core";
import { parseEngineRegistryCore } from "./registry.core";
import { sleepMsAdapter } from "./runtime.adapter";
import { activeRegistryJson, bumpWriteSeq, inImmediateTxn, withEngineDbAdapter } from "./sqlite-pool.adapter";
import { decodeSignalRow } from "./sqlite-row.core";
import type { CorrIdSqlRow, DbSession, SignalSqlRow } from "./sqlite-row.types";
import { insertJournalInTxn } from "./sqlite-signals-write.wire";
import type { JournalInsert } from "./store.types";

const TERMINAL_SIGNAL_STATUSES: readonly string[] = Object.freeze(["committed", "cancelled", "cancelled_revoked", "dlq", "expired"]);

const reclaimSchemaOf = (
  registry: ReturnType<typeof parseEngineRegistryCore> | null,
  sig: ReturnType<typeof decodeSignalRow>,
): SchemaNode | null => {
  const parsed = parseSignalTarget(sig.target);
  if (parsed.kind === "cell") return registry?.cells[parsed.cellId]?.messages[parsed.msgName]?.schema ?? null;
  if (parsed.kind === "topic" && sig.target_cell !== null) return registry?.cells[sig.target_cell]?.subscribes[sig.target]?.schema ?? null;
  return null;
};

const reclaimSignalsInTxn = (
  db: DbSession,
  nowMs: number,
  leaseReclaimCode: string,
  registry: ReturnType<typeof parseEngineRegistryCore> | null,
): number => {
  let reclaimed = 0;
  for (const raw of db.all<SignalSqlRow>(
    "SELECT * FROM signals WHERE status = 'leased' AND leased_until IS NOT NULL AND leased_until <= ?",
    [nowMs],
  )) {
    const sig = decodeSignalRow(raw);
    if (db.run("UPDATE signals SET status = 'queued', leased_until = NULL WHERE id = ? AND status = 'leased'", [sig.id]).changes !== 1)
      continue;
    reclaimed += 1;
    const { cellType, partitionKey } = safeParseTargetCellPartsCore(sig.target, sig.target_cell);
    const schema = reclaimSchemaOf(registry, sig);
    const inputJson = schema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), schema)) : sig.payload_ref;
    insertJournalInTxn(db, {
      turn_id: deriveTurnUuidCore(sig.permit_id, sig.id, sig.attempts, sha256HexAdapter),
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

export function reclaimExpiredLeasesDb(store: EngineStoreHandle, nowMs: number, leaseReclaimCode: string): number {
  return inImmediateTxn(store, (db) => {
    const regRaw = activeRegistryJson(db);
    const registry = regRaw !== null ? parseEngineRegistryCore(regRaw) : null;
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
    if (row === null) throw createCapcliError("E_CONTRACT_VIOLATION", `dlq signal not found ${signalId}`, "caller");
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

export const cancelSignalDb = (store: EngineStoreHandle, cancelKey: string, scopeKey: string): number =>
  inImmediateTxn(
    store,
    (db) =>
      db.run("UPDATE signals SET status = 'cancelled' WHERE cancel_key = ? AND (? = '*' OR scope_key = ?) AND status = 'queued'", [
        cancelKey,
        scopeKey,
        scopeKey,
      ]).changes,
  );

export async function readWaitSignalStatus(
  store: EngineStoreHandle,
  corrId: string,
  scopeKey: string,
  timeoutMs: number,
  clockFn: () => number,
): Promise<WaitStatus> {
  const deadline = clockFn() + timeoutMs;
  for (;;) {
    const now = clockFn();
    const rows = withEngineDbAdapter(store, "ro", (db) =>
      db.all<{ status: string; deliver_at: number }>(
        "SELECT status, deliver_at FROM signals WHERE corr_id = ? AND (? = '*' OR scope_key = ?)",
        [corrId, scopeKey, scopeKey],
      ),
    );
    if (rows.length === 0) return "settled";
    if (rows.some((r) => r.status === "ambiguous")) return "parked_gate";
    if (rows.every((r) => TERMINAL_SIGNAL_STATUSES.includes(r.status))) return "settled";
    if (!rows.some((r) => r.status === "leased") && rows.filter((r) => r.status === "queued").every((r) => r.deliver_at > now + 250))
      return "parked_backoff";
    if (now >= deadline) return "timeout";
    await sleepMsAdapter(25);
  }
}

export function assertStagedJournalOutcome(row: JournalInsert): JournalInsert {
  if (!JOURNAL_OUTCOMES.includes(row.outcome)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt journal outcome", "engine");
  return row;
}
