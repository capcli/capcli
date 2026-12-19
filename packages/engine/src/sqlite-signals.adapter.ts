import {
  type AdmissionEmitResult,
  type EngineStoreHandle,
  type IoReply,
  JOURNAL_OUTCOMES,
  type SignalPriority,
  type WaitStatus,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs, deriveTurnUuid } from "@capcli/sdk";
import type { EngineRegistry } from "./driver.types";
import type { RawTurnRows, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
import { parseEngineRegistryCore } from "./registry.core";
import { sleepMsAdapter } from "./runtime.adapter";
import { activeRegistryJson, bumpWriteSeq, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
import type { CellSqlRow, CorrIdSqlRow, JournalSqlRow, PermitSqlRow, SignalSqlRow, SqlParams } from "./sqlite-row.core";
import { decodeCellRow, decodeJournalRow, decodePermitRow, decodeSignalRow } from "./sqlite-row.core";
import type { JournalInsert, PermitRow, SignalInsert, SignalRow } from "./store.types";

const TERMINAL_SIGNAL_STATUSES: ReadonlySet<string> = new Set(["committed", "cancelled", "cancelled_revoked", "dlq", "expired"]);
const QUEUE_MAX_ITEMS = 10_000;
const BLOB_REF_RE = /"blob:\/\/([0-9a-f]{64})"/g;
const extractBlobShas = (jsonText: string): readonly string[] => {
  const shas: string[] = [];
  for (const m of jsonText.matchAll(BLOB_REF_RE)) if (m[1] !== undefined) shas.push(m[1]);
  return [...new Set(shas)];
};
const detachSignalBlobs = (db: Parameters<Parameters<typeof inImmediateTxn>[1]>[0], scopeKey: string, signalId: string): void => {
  db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = 'signal' AND ref_id = ?", [scopeKey, signalId]);
};
const targetCellPart = (
  target: string,
  targetCell: string | null,
  registry: EngineRegistry | null,
): { readonly cellId: string; readonly partitionKey: string } | null => {
  if (target.startsWith("io.")) return null;
  if (targetCell !== null) {
    const cell = registry?.cells[targetCell];
    if (cell?.concurrency.mode === "singleton") return { cellId: targetCell, partitionKey: "_singleton" };
    return null;
  }
  const parsed = parseSignalTarget(target);
  if (parsed.kind !== "cell") return null;
  const cell = registry?.cells[parsed.cellId];
  const pk = parsed.partitionKey ?? (cell?.concurrency.mode === "singleton" ? "_singleton" : "");
  return pk.length > 0 ? { cellId: parsed.cellId, partitionKey: pk } : null;
};

export function insertSignalInTxn(db: Parameters<Parameters<typeof inImmediateTxn>[1]>[0], s: SignalInsert): void {
  db.run(
    "INSERT OR IGNORE INTO signals (id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, cancel_key, deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      s.id,
      s.target,
      s.target_cell,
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
    ],
  );
}

export function insertJournalInTxn(db: Parameters<Parameters<typeof inImmediateTxn>[1]>[0], row: JournalInsert): void {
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
  db: Parameters<Parameters<typeof inImmediateTxn>[1]>[0],
  outboxId: string,
  scopeKey: string,
  replyTo: string,
  signalId: string,
  reply: IoReply,
  dedupPrefix: string,
  nowMs: number,
): void {
  const src = db
    .query<{ permit_id: string; root_id: string; corr_id: string; priority: string; schema_ver: number }, [string]>(
      "SELECT permit_id, root_id, corr_id, priority, schema_ver FROM signals WHERE id = ? LIMIT 1",
    )
    .get(signalId);
  insertSignalInTxn(db, {
    id: `${dedupPrefix}_${outboxId}`,
    target: replyTo,
    target_cell: null,
    payload_ref: canonicalizeJcs(assertStrictJcs(reply)),
    permit_id: src?.permit_id ?? "",
    root_id: src?.root_id ?? "",
    scope_key: scopeKey,
    corr_id: src?.corr_id ?? outboxId,
    causation_id: signalId,
    cancel_key: null,
    deliver_at: nowMs,
    idempotency_key: `${dedupPrefix}:${outboxId}`,
    priority: reqPriorityOf(src?.priority),
    schema_ver: src?.schema_ver ?? 1,
    precondition_json: null,
    taint: "untrusted",
    status: "queued",
    audit_meta_json: null,
  });
}

export interface AdmissionRowsInTxn {
  readonly permit: PermitRow | null;
  readonly liveEpoch: number;
  readonly corrTurnCount: number;
  readonly queueFull: boolean;
  readonly registryJson: string | null;
}

export function readAdmissionRowsInTxn(
  db: Parameters<Parameters<typeof inImmediateTxn>[1]>[0],
  cellType: string,
  partitionKey: string,
  scopeKey: string,
  permitId: string,
  corrId?: string,
): AdmissionRowsInTxn {
  const pRow = db.query<PermitSqlRow, [string]>("SELECT * FROM permits WHERE id = ? LIMIT 1").get(permitId);
  const cRow =
    cellType.length > 0
      ? db
          .query<CellSqlRow, [string, string, string]>(
            "SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
          )
          .get(cellType, scopeKey, partitionKey)
      : null;
  const cnt = (sql: string, params: readonly SqlParams[]): number => {
    const row = db.query<{ cnt: number }, SqlParams[]>(sql).get(...params);
    return row === null ? 0 : row.cnt;
  };
  return {
    permit: pRow === null ? null : decodePermitRow(pRow),
    liveEpoch: cRow === null ? 0 : decodeCellRow(cRow).state_epoch,
    corrTurnCount: corrId !== undefined ? cnt("SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [corrId]) : 0,
    queueFull: cnt("SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')", []) >= QUEUE_MAX_ITEMS,
    registryJson: activeRegistryJsonOf(db),
  };
}

const activeRegistryJsonOf = (db: Parameters<Parameters<typeof inImmediateTxn>[1]>[0]): string | null => {
  const row = db
    .query<{ registry_json: string | null }, []>(
      "SELECT b.registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
    )
    .get();
  return row === null ? null : row.registry_json;
};

const reqPriorityOf = (v: string | undefined): SignalPriority => {
  const p = v ?? "WORK";
  if (p !== "CONTROL" && p !== "OPS" && p !== "WORK") return "WORK";
  return p;
};

export function readTurnRowsAdapter(store: EngineStoreHandle, signal: SignalRow): RawTurnRows {
  return withEngineDb(store, "ro", (db) => {
    const registryRaw = activeRegistryJsonOf(db);
    const registry = registryRaw !== null ? parseEngineRegistryCore(registryRaw) : null;
    const part = targetCellPart(signal.target, signal.target_cell, registry);
    const cRow =
      part !== null
        ? db
            .query<CellSqlRow, [string, string, string]>(
              "SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
            )
            .get(part.cellId, signal.scope_key, part.partitionKey)
        : null;
    const pRow = db.query<PermitSqlRow, [string]>("SELECT * FROM permits WHERE id = ? LIMIT 1").get(signal.permit_id);
    const rootRow =
      signal.root_id !== signal.permit_id
        ? db.query<PermitSqlRow, [string]>("SELECT * FROM permits WHERE id = ? LIMIT 1").get(signal.root_id)
        : null;
    const cntRow = db.query<{ cnt: number }, [string]>("SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?").get(signal.corr_id);
    return {
      cell: cRow === null ? null : decodeCellRow(cRow),
      permit: pRow === null ? null : decodePermitRow(pRow),
      rootPermit: rootRow === null ? null : decodePermitRow(rootRow),
      corrTurnCount: cntRow === null ? 0 : cntRow.cnt,
      registryJson: registryRaw,
    };
  });
}

export function insertAdmittedSignalInTxn(
  db: Parameters<Parameters<typeof inImmediateTxn>[1]>[0],
  input: {
    readonly signalId: string;
    readonly permitId: string;
    readonly rootId: string;
    readonly scopeKey: string;
    readonly corrId: string;
    readonly resolvedTarget: string;
    readonly auditPayloadJson: string;
    readonly idempotencyKey: string;
    readonly priority: SignalPriority;
    readonly schemaVer: number;
    readonly preconditionJson: string | null;
    readonly taint: "clean" | "untrusted";
    readonly auditMetaJson: string | null;
  },
  nowMs: number,
): AdmissionEmitResult {
  const dup = db
    .query<CorrIdSqlRow, [string, string, string]>(
      "SELECT id, corr_id FROM signals WHERE scope_key = ? AND target = ? AND idempotency_key = ? LIMIT 1",
    )
    .get(input.scopeKey, input.resolvedTarget, input.idempotencyKey);
  if (dup !== null) return { signal_id: dup.id, corr_id: dup.corr_id, state_modified: false, deduplicated: true };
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

const busyKeyOf = (scopeKey: string, target: string, targetCell: string | null, registry: EngineRegistry | null): string => {
  const part = targetCellPart(target, targetCell, registry);
  return part !== null ? `${scopeKey}\0${part.cellId}\0${part.partitionKey}` : `${scopeKey}\0${targetCell ?? ""}\0${target}`;
};

export function claimNextSignalsAdapter(store: EngineStoreHandle, leaseUntil: number, limit: number, nowMs: number): readonly SignalRow[] {
  return inImmediateTxn(store, (db) => {
    const locked = db.query<{ cutover_locked: number }, []>("SELECT cutover_locked FROM runtime_meta WHERE id = 1").get();
    if (locked !== null && locked.cutover_locked !== 0) return [];
    const regRaw = activeRegistryJson(db);
    const registry = regRaw !== null ? parseEngineRegistryCore(regRaw) : null;
    const busy = new Set<string>(
      db
        .query<SignalSqlRow, []>("SELECT * FROM signals WHERE status = 'leased'")
        .all()
        .map((r) => busyKeyOf(r.scope_key, r.target, r.target_cell, registry)),
    );
    const candidates = db
      .query<SignalSqlRow, [number, number]>(
        "SELECT * FROM signals WHERE status = 'queued' AND deliver_at <= ? ORDER BY CASE priority WHEN 'CONTROL' THEN 0 WHEN 'OPS' THEN 1 ELSE 2 END ASC, deliver_at ASC, id ASC LIMIT ?",
      )
      .all(nowMs, Math.max(limit * 4, 16))
      .map(decodeSignalRow);
    const claimed: SignalRow[] = [];
    for (const sig of candidates) {
      if (claimed.length >= limit) break;
      const key = busyKeyOf(sig.scope_key, sig.target, sig.target_cell, registry);
      if (busy.has(key)) continue;
      const part = targetCellPart(sig.target, sig.target_cell, registry);
      const cellStatus =
        part !== null
          ? db
              .query<{ status: string }, [string, string, string]>(
                "SELECT status FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
              )
              .get(part.cellId, sig.scope_key, part.partitionKey)
          : cellStatusForDirectTarget(db, sig.target, sig.scope_key);
      if (
        cellStatus !== null &&
        (cellStatus.status === "quarantined" || cellStatus.status === "paused" || cellStatus.status === "retired")
      ) {
        continue;
      }
      const res = db.run(
        "UPDATE signals SET status = 'leased', leased_until = ?, attempts = attempts + 1 WHERE id = ? AND status = 'queued'",
        [leaseUntil, sig.id],
      );
      if (res.changes === 1) {
        busy.add(key);
        claimed.push({ ...sig, status: "leased", leased_until: leaseUntil, attempts: sig.attempts + 1 });
      }
    }
    return claimed;
  });
}

const cellStatusForDirectTarget = (
  db: Parameters<Parameters<typeof inImmediateTxn>[1]>[0],
  target: string,
  scopeKey: string,
): { readonly status: string } | null => {
  const colon = target.indexOf(":");
  const end = colon >= 0 ? colon : target.indexOf(".");
  const cellId = end > 0 ? target.slice(0, end) : "";
  if (cellId.length === 0 || target.startsWith("io.")) return null;
  return db
    .query<{ status: string }, [string, string]>(
      "SELECT status FROM cells WHERE cell_type = ? AND scope_key = ? AND deleted_at IS NULL ORDER BY state_epoch DESC LIMIT 1",
    )
    .get(cellId, scopeKey);
};

export function preDebitPermitBudgetAdapter(store: EngineStoreHandle, permitId: string, rootId: string, units: number): void {
  inImmediateTxn(store, (db) => {
    const res = db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [units, permitId, units]);
    if (res.changes === 0) throw createCapcliError("E_BUDGET_EXHAUSTED", `permit ${permitId} budget exhausted`, "caller");
    if (rootId !== permitId) {
      const rootRes = db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [units, rootId, units]);
      if (rootRes.changes === 0) throw createCapcliError("E_BUDGET_EXHAUSTED", `root permit ${rootId} budget exhausted`, "caller");
    }
    bumpWriteSeq(db);
  });
}

export function commitTurnPlanAdapter(
  store: EngineStoreHandle,
  plan: TurnCommitPlan,
): { readonly claimed: number; readonly committed: number; readonly failed: number } {
  return inImmediateTxn(store, (db) => {
    const claimed = db.run("UPDATE signals SET status = ?, leased_until = NULL WHERE id = ? AND status = 'leased'", [
      plan.terminalStatus,
      plan.signalId,
    ]);
    if (claimed.changes === 0) return { claimed: 0, committed: 0, failed: 0 };
    if (plan.cellWrite !== null) {
      const cw = plan.cellWrite;
      if (cw.mode === "delete") {
        db.run(
          "UPDATE cells SET deleted_at = ?, status = 'deleted', state_epoch = ?, last_ts = ? WHERE cell_type = ? AND scope_key = ? AND partition_key = ?",
          [cw.lastTs, cw.nextEpoch, cw.lastTs, cw.cellType, cw.scopeKey, cw.partitionKey],
        );
        db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = 'cell' AND ref_id = ?", [
          cw.scopeKey,
          `${cw.cellType}:${cw.partitionKey}`,
        ]);
      } else {
        db.run(
          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, paused_until, retired_at, deleted_at, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, NULL, ?) ON CONFLICT(cell_type, scope_key, partition_key) DO UPDATE SET schema_ver=excluded.schema_ver, state_epoch=excluded.state_epoch, taint=excluded.taint, json_state=excluded.json_state, status='active', deleted_at=NULL, last_ts=excluded.last_ts",
          [cw.cellType, cw.scopeKey, cw.partitionKey, cw.schemaVer, cw.nextEpoch, cw.nextTaint, cw.nextJsonState ?? "null", cw.lastTs],
        );
      }
    }
    for (const c of plan.cancelMatches) {
      const col = c.matchKind === "cancel_key" ? "cancel_key" : "corr_id";
      db.run(
        `UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND ${col === "cancel_key" ? "cancel_key" : "corr_id"} = ? AND status = 'queued'`,
        [plan.journalRow.scope_key, c.matchValue],
      );
    }
    for (const child of plan.childSignals) insertSignalInTxn(db, child);
    for (const item of plan.ioOutboxItems) {
      db.run(
        "INSERT OR IGNORE INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?)",
        [
          item.id,
          item.signal_id,
          plan.journalRow.permit_id,
          item.resource_id,
          item.op,
          item.scope_key,
          item.req_json,
          item.reply_to,
          item.idempotency_key,
          item.deliver_at,
          item.created_at,
        ],
      );
    }
    detachSignalBlobs(db, plan.journalRow.scope_key, plan.signalId);
    insertJournalInTxn(db, plan.journalRow);
    bumpWriteSeq(db);
    return { claimed: 1, committed: plan.terminalStatus === "committed" ? 1 : 0, failed: plan.terminalStatus === "dlq" ? 1 : 0 };
  });
}

export function commitTurnFaultPlanAdapter(
  store: EngineStoreHandle,
  plan: TurnFaultPlan,
): { readonly claimed: number; readonly committed: number; readonly failed: number } {
  return inImmediateTxn(store, (db) => {
    const updated = db.run("UPDATE signals SET status = ?, deliver_at = ?, leased_until = NULL WHERE id = ? AND status = 'leased'", [
      plan.nextSignalStatus,
      plan.nextDeliverAt,
      plan.signalId,
    ]);
    if (updated.changes !== 1) return { claimed: 0, committed: 0, failed: 0 };
    if (plan.quarantineCell !== null) {
      const q = plan.quarantineCell;
      db.run("UPDATE cells SET status = 'quarantined', paused_until = ? WHERE cell_type = ? AND scope_key = ? AND partition_key = ?", [
        plan.journalRow.ingest_ts,
        q.cellType,
        q.scopeKey,
        q.partitionKey,
      ]);
    }
    if (plan.revokePermitId !== null) {
      db.run("UPDATE permits SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [plan.journalRow.ingest_ts, plan.revokePermitId]);
      db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE permit_id = ? AND status = 'queued'", [plan.revokePermitId]);
    }
    for (const refundId of plan.refundBudgetPermitIds) {
      db.run("UPDATE permits SET turn_budget = turn_budget + 1 WHERE id = ?", [refundId]);
    }
    if (plan.nextSignalStatus === "dlq") detachSignalBlobs(db, plan.journalRow.scope_key, plan.signalId);
    insertJournalInTxn(db, plan.journalRow);
    bumpWriteSeq(db);
    return { claimed: 1, committed: 0, failed: 1 };
  });
}

export function insertDeniedJournalAdapter(store: EngineStoreHandle, row: JournalInsert): void {
  inImmediateTxn(store, (db) => {
    insertJournalInTxn(db, row);
    bumpWriteSeq(db);
  });
}

export function readJournalByCorrAdapter(store: EngineStoreHandle, corrId: string): readonly ReturnType<typeof decodeJournalRow>[] {
  return withEngineDb(store, "ro", (db) =>
    db.query<JournalSqlRow, [string]>("SELECT * FROM journal WHERE corr_id = ? ORDER BY seq ASC").all(corrId).map(decodeJournalRow),
  );
}

export function reclaimExpiredLeasesAdapter(store: EngineStoreHandle, nowMs: number, leaseReclaimCode: string): number {
  return inImmediateTxn(store, (db) => {
    const expired = db
      .query<SignalSqlRow, [number]>("SELECT * FROM signals WHERE status = 'leased' AND leased_until IS NOT NULL AND leased_until <= ?")
      .all(nowMs);
    let reclaimed = 0;
    for (const raw of expired) {
      const sig = decodeSignalRow(raw);
      const res = db.run("UPDATE signals SET status = 'queued', leased_until = NULL WHERE id = ? AND status = 'leased'", [sig.id]);
      if (res.changes === 1) {
        reclaimed += 1;
        insertJournalInTxn(db, {
          turn_id: deriveTurnUuid(sig.permit_id, sig.id, sig.attempts),
          signal_id: sig.id,
          corr_id: sig.corr_id,
          target: sig.target,
          cell_type: cellTypeOfTarget(sig.target, sig.target_cell),
          partition_key: partitionOfTarget(sig.target),
          scope_key: sig.scope_key,
          permit_id: sig.permit_id,
          audit_meta_json: sig.audit_meta_json,
          input_json: sig.payload_ref,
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
    }
    const regRaw = activeRegistryJson(db);
    const registry = regRaw !== null ? parseEngineRegistryCore(regRaw) : null;
    const stuckIo = db
      .query<{ id: string; resource_id: string; op: string }, [number]>(
        "SELECT id, resource_id, op FROM io_outbox WHERE status = 'in_flight' AND leased_until IS NOT NULL AND leased_until <= ?",
      )
      .all(nowMs);
    for (const row of stuckIo) {
      const delivery = registry?.resources[row.resource_id]?.operations[row.op]?.delivery;
      reclaimed +=
        delivery === "at_most_once"
          ? db.run("UPDATE io_outbox SET status = 'ambiguous', error_code = 'E_IO_AMBIGUOUS', leased_until = NULL WHERE id = ?", [row.id])
              .changes
          : db.run("UPDATE io_outbox SET status = 'pending', leased_until = NULL WHERE id = ?", [row.id]).changes;
    }
    if (reclaimed > 0) bumpWriteSeq(db);
    return reclaimed;
  });
}

const cellTypeOfTarget = (target: string, targetCell: string | null): string => {
  if (targetCell !== null) return targetCell;
  const colon = target.indexOf(":");
  const end = colon >= 0 ? colon : target.indexOf(".");
  return end > 0 ? target.slice(0, end) : "";
};
const partitionOfTarget = (target: string): string => {
  const colon = target.indexOf(":");
  const dot = target.indexOf(".");
  if (colon >= 0 && dot > colon) return target.slice(colon + 1, dot);
  return "";
};

export function replayDlqSignalAdapter(store: EngineStoreHandle, signalId: string, dryRun: boolean, nowMs: number): AdmissionEmitResult {
  return inImmediateTxn(store, (db) => {
    const row = db
      .query<CorrIdSqlRow, [string, string]>(
        "SELECT id, corr_id FROM signals WHERE status = 'dlq' AND (id = ? OR target = ?) ORDER BY deliver_at DESC LIMIT 1",
      )
      .get(signalId, signalId);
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

export function cancelSignalAdapter(store: EngineStoreHandle, cancelKey: string, scopeKey: string): number {
  return inImmediateTxn(
    store,
    (db) =>
      db.run("UPDATE signals SET status = 'cancelled' WHERE cancel_key = ? AND (? = '*' OR scope_key = ?) AND status = 'queued'", [
        cancelKey,
        scopeKey,
        scopeKey,
      ]).changes,
  );
}

export async function readWaitSignalStatusAdapter(
  store: EngineStoreHandle,
  corrId: string,
  timeoutMs: number,
  clockFn: () => number,
): Promise<WaitStatus> {
  const deadline = clockFn() + timeoutMs;
  for (;;) {
    const now = clockFn();
    const rows = withEngineDb(store, "ro", (db) =>
      db.query<{ status: string; deliver_at: number }, [string]>("SELECT status, deliver_at FROM signals WHERE corr_id = ?").all(corrId),
    );
    if (rows.length === 0) return "settled";
    if (rows.some((r) => r.status === "ambiguous")) return "parked_gate";
    if (rows.every((r) => TERMINAL_SIGNAL_STATUSES.has(r.status))) return "settled";
    if (!rows.some((r) => r.status === "leased") && rows.filter((r) => r.status === "queued").every((r) => r.deliver_at > now + 250)) {
      return "parked_backoff";
    }
    if (now >= deadline) return "timeout";
    await sleepMsAdapter(25);
  }
}

export function assertStagedJournalOutcome(row: JournalInsert): JournalInsert {
  if (!JOURNAL_OUTCOMES.includes(row.outcome)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt journal outcome", "engine");
  return row;
}
