import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import {
  type AdmissionEmitInput,
  type AdmissionEmitResult,
  type AttentionSnapshot,
  DEFAULT_SYSTEM_LIMITS,
  type DispatchCycleResult,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type IoExecutionResult,
  type IoReply,
  JOURNAL_OUTCOMES,
  type JcsObject,
  type JcsValue,
  type LifecycleSweepResult,
  type PrometheusSnapshot,
  type ReconcileIoInput,
  type SnapshotBackupResult,
  type WaitStatus,
  createCapcliError,
  parseSignalTarget,
  parseTargetPrefix,
} from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
import type { IoOutboxQuotaRecord, RawAdmissionRows, RawTurnRows, ReadonlyViewRows, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
import { readFreeDiskPctAdapter } from "./fs-vault.adapter";
import { asSqlRecord, optSqlStr, reqSqlNum, reqSqlStr } from "./sqlite-row.core";
import { inImmediateTxn, withRoDb, withRwDb } from "./sqlite-store.adapter";
import { parseRegistryJsonCore } from "./store.core";
import type { CellRow, IoOutboxStatus, JournalRow, PermitRow, SignalRow } from "./store.types";

const QUEUE_MAX_ITEMS = 10_000;
const IO_LEASE_MS = 60_000;
const DAY_MS = 86_400_000;
const TERMINAL_SIGNAL_STATUSES = new Set(["committed", "cancelled", "cancelled_revoked", "dlq", "expired"]);

const optSqlNum = (r: Record<string, unknown>, k: string): number | null => {
  const v = r[k];
  if (v !== null && (typeof v !== "number" || !Number.isFinite(v)))
    throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite column ${k}`, "engine");
  return v;
};
const partKeyOf = (scopeKey: string, target: string): string => {
  const p = parseTargetPrefix(target);
  return `${scopeKey}\0${p.kind === "cell" ? p.cellId : ""}:${p.kind === "cell" ? (p.partitionKey ?? "") : ""}`;
};
const decodePermit = (value: unknown): PermitRow => {
  const r = asSqlRecord(value);
  return {
    id: reqSqlStr(r, "id"),
    root_id: reqSqlStr(r, "root_id"),
    token_hash: reqSqlStr(r, "token_hash"),
    principal: reqSqlStr(r, "principal") as PermitRow["principal"],
    taint: reqSqlStr(r, "taint") as PermitRow["taint"],
    scope_key: reqSqlStr(r, "scope_key"),
    rights_json: reqSqlStr(r, "rights_json"),
    webhook_resource: optSqlStr(r, "webhook_resource"),
    turn_budget: reqSqlNum(r, "turn_budget"),
    paused_until: optSqlNum(r, "paused_until"),
    expires_at: optSqlNum(r, "expires_at"),
    revoked_at: optSqlNum(r, "revoked_at"),
  };
};
const decodeCell = (value: unknown): CellRow => {
  const r = asSqlRecord(value);
  return {
    cell_type: reqSqlStr(r, "cell_type"),
    scope_key: reqSqlStr(r, "scope_key"),
    partition_key: reqSqlStr(r, "partition_key"),
    schema_ver: reqSqlNum(r, "schema_ver"),
    state_epoch: reqSqlNum(r, "state_epoch"),
    taint: reqSqlStr(r, "taint") as CellRow["taint"],
    json_state: reqSqlStr(r, "json_state"),
    status: reqSqlStr(r, "status") as CellRow["status"],
    paused_until: optSqlNum(r, "paused_until"),
    retired_at: optSqlNum(r, "retired_at"),
    deleted_at: optSqlNum(r, "deleted_at"),
    last_ts: reqSqlNum(r, "last_ts"),
  };
};
const decodeSignal = (value: unknown): SignalRow => {
  const r = asSqlRecord(value);
  return {
    id: reqSqlStr(r, "id"),
    target: reqSqlStr(r, "target"),
    payload_ref: reqSqlStr(r, "payload_ref"),
    permit_id: reqSqlStr(r, "permit_id"),
    root_id: reqSqlStr(r, "root_id"),
    scope_key: reqSqlStr(r, "scope_key"),
    corr_id: reqSqlStr(r, "corr_id"),
    causation_id: optSqlStr(r, "causation_id"),
    reply_to: optSqlStr(r, "reply_to"),
    cancel_key: optSqlStr(r, "cancel_key"),
    deliver_at: reqSqlNum(r, "deliver_at"),
    idempotency_key: reqSqlStr(r, "idempotency_key"),
    priority: reqSqlStr(r, "priority") as SignalRow["priority"],
    schema_ver: reqSqlNum(r, "schema_ver"),
    precondition_json: optSqlStr(r, "precondition_json"),
    taint: reqSqlStr(r, "taint") as SignalRow["taint"],
    attempts: reqSqlNum(r, "attempts"),
    leased_until: optSqlNum(r, "leased_until"),
    status: reqSqlStr(r, "status") as SignalRow["status"],
    audit_meta_json: optSqlStr(r, "audit_meta_json"),
  };
};
const decodeJournal = (value: unknown): JournalRow => {
  const r = asSqlRecord(value);
  const outcome = JOURNAL_OUTCOMES.find((o) => o === r["outcome"]);
  if (outcome === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt journal outcome", "engine");
  return {
    seq: reqSqlNum(r, "seq"),
    turn_id: reqSqlStr(r, "turn_id"),
    signal_id: reqSqlStr(r, "signal_id"),
    corr_id: reqSqlStr(r, "corr_id"),
    target: reqSqlStr(r, "target"),
    cell_type: reqSqlStr(r, "cell_type"),
    partition_key: reqSqlStr(r, "partition_key"),
    scope_key: reqSqlStr(r, "scope_key"),
    permit_id: reqSqlStr(r, "permit_id"),
    audit_meta_json: optSqlStr(r, "audit_meta_json"),
    input_json: reqSqlStr(r, "input_json"),
    pre_state_json: optSqlStr(r, "pre_state_json"),
    prefetched_json: optSqlStr(r, "prefetched_json"),
    ctx_ts: reqSqlNum(r, "ctx_ts"),
    outcome,
    duration_ms: reqSqlNum(r, "duration_ms"),
    attempts: reqSqlNum(r, "attempts"),
    budget_spent: reqSqlNum(r, "budget_spent"),
    error_code: optSqlStr(r, "error_code"),
    state_diff_json: optSqlStr(r, "state_diff_json"),
    effects_json: reqSqlStr(r, "effects_json"),
    logs_json: reqSqlStr(r, "logs_json"),
    ingest_ts: reqSqlNum(r, "ingest_ts"),
  };
};
const activeRegistryJson = (db: Database): string | null => {
  const row = db
    .query("SELECT b.registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1")
    .get();
  return row === null ? null : optSqlStr(asSqlRecord(row), "registry_json");
};
const countQuery = (db: Database, sql: string, ...params: (string | number)[]): number =>
  reqSqlNum(asSqlRecord(db.query(sql).get(...params)), "cnt");
const insertJournal = (db: Database, row: Omit<JournalRow, "seq">): void => {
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
};
const insertSignal = (db: Database, s: Omit<SignalRow, "attempts" | "leased_until">): void => {
  db.run(
    "INSERT OR IGNORE INTO signals (id, target, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, reply_to, cancel_key, deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)",
    [
      s.id,
      s.target,
      s.payload_ref,
      s.permit_id,
      s.root_id,
      s.scope_key,
      s.corr_id,
      s.causation_id,
      s.reply_to,
      s.cancel_key,
      s.deliver_at,
      s.idempotency_key,
      s.priority,
      s.schema_ver,
      s.precondition_json,
      s.taint,
      s.status,
      s.audit_meta_json ?? null,
    ],
  );
};
const enqueueReply = (
  db: Database,
  outboxId: string,
  scopeKey: string,
  replyTo: string,
  signalId: string,
  reply: IoReply,
  dedupPrefix: string,
): void => {
  const src = db.query("SELECT permit_id, root_id, corr_id, priority, schema_ver FROM signals WHERE id = ? LIMIT 1").get(signalId);
  const s = src !== null ? asSqlRecord(src) : null;
  insertSignal(db, {
    id: `${dedupPrefix}_${outboxId}`,
    target: replyTo,
    payload_ref: canonicalizeJcs(assertStrictJcs(reply)),
    permit_id: s !== null ? reqSqlStr(s, "permit_id") : "",
    root_id: s !== null ? reqSqlStr(s, "root_id") : "",
    scope_key: scopeKey,
    corr_id: s !== null ? reqSqlStr(s, "corr_id") : outboxId,
    causation_id: signalId,
    reply_to: null,
    cancel_key: null,
    deliver_at: Date.now(),
    idempotency_key: `${dedupPrefix}:${outboxId}`,
    priority: s !== null ? (reqSqlStr(s, "priority") as SignalRow["priority"]) : "WORK",
    schema_ver: s !== null ? reqSqlNum(s, "schema_ver") : 1,
    precondition_json: null,
    taint: "untrusted",
    status: "queued",
    audit_meta_json: null,
  });
};

export function insertAdmittedSignalAdapter(
  store: EngineStoreHandle,
  input: AdmissionEmitInput,
  resolvedTarget: string,
  auditPayload: JcsValue,
  idempotencyKey: string,
): AdmissionEmitResult {
  return inImmediateTxn(store, (db) => {
    const dup = db
      .query("SELECT id, corr_id FROM signals WHERE scope_key = ? AND target = ? AND idempotency_key = ? LIMIT 1")
      .get(input.scopeKey, resolvedTarget, idempotencyKey);
    if (dup !== null) {
      const d = asSqlRecord(dup);
      return { signal_id: reqSqlStr(d, "id"), corr_id: reqSqlStr(d, "corr_id"), state_modified: false, deduplicated: true };
    }
    const pRow = db.query("SELECT root_id FROM permits WHERE id = ? LIMIT 1").get(input.permitId);
    const rootId = pRow !== null ? reqSqlStr(asSqlRecord(pRow), "root_id") : input.permitId;
    const regRaw = activeRegistryJson(db);
    const reg = regRaw !== null ? parseRegistryJsonCore(regRaw) : null;
    const parsedTarget = parseTargetPrefix(resolvedTarget);
    const cellId = parsedTarget.kind === "cell" ? parsedTarget.cellId : "";
    const schemaVer = reg?.cells[cellId]?.schema_ver ?? 1;
    const corrId = input.corrId ?? input.signalId;
    insertSignal(db, {
      id: input.signalId,
      target: resolvedTarget,
      payload_ref: canonicalizeJcs(auditPayload),
      permit_id: input.permitId,
      root_id: rootId,
      scope_key: input.scopeKey,
      corr_id: corrId,
      causation_id: null,
      reply_to: null,
      cancel_key: null,
      deliver_at: Date.now(),
      idempotency_key: idempotencyKey,
      priority: input.priority ?? "WORK",
      schema_ver: schemaVer,
      precondition_json: input.precondition !== undefined ? canonicalizeJcs(assertStrictJcs(input.precondition)) : null,
      taint: input.taint,
      status: "queued",
      audit_meta_json: input.auditMetaJson ?? null,
    });
    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
    return { signal_id: input.signalId, corr_id: corrId, state_modified: true, deduplicated: false };
  });
}

export function readAdmissionRowsAdapter(
  store: EngineStoreHandle,
  cellType: string,
  partitionKey: string,
  scopeKey: string,
  permitId: string,
  corrId?: string,
): RawAdmissionRows {
  return withRoDb(store, (db) => {
    const pRow = db.query("SELECT * FROM permits WHERE id = ? LIMIT 1").get(permitId);
    const cRow =
      cellType.length > 0
        ? db
            .query(
              "SELECT state_epoch FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
            )
            .get(cellType, scopeKey, partitionKey)
        : null;
    return {
      permit: pRow === null ? null : decodePermit(pRow),
      liveEpoch: cRow === null ? 0 : reqSqlNum(asSqlRecord(cRow), "state_epoch"),
      corrTurnCount: corrId !== undefined ? countQuery(db, "SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", corrId) : 0,
      queueFull: countQuery(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')") >= QUEUE_MAX_ITEMS,
      registryJson: activeRegistryJson(db),
    };
  });
}

export function readTurnRowsAdapter(store: EngineStoreHandle, signal: SignalRow): RawTurnRows {
  return withRoDb(store, (db) => {
    const parsed = parseTargetPrefix(signal.target);
    const pk = parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "";
    const cRow =
      parsed.kind === "cell"
        ? db
            .query(
              "SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND (partition_key = ? OR (? = '' AND partition_key = '_singleton')) AND deleted_at IS NULL LIMIT 1",
            )
            .get(parsed.cellId, signal.scope_key, pk, pk)
        : null;
    const pRow = db.query("SELECT * FROM permits WHERE id = ? LIMIT 1").get(signal.permit_id);
    const rootRow = signal.root_id !== signal.permit_id ? db.query("SELECT * FROM permits WHERE id = ? LIMIT 1").get(signal.root_id) : null;
    return {
      cell: cRow === null ? null : decodeCell(cRow),
      permit: pRow === null ? null : decodePermit(pRow),
      rootPermit: rootRow === null ? null : decodePermit(rootRow),
      corrTurnCount: countQuery(db, "SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", signal.corr_id),
      registryJson: activeRegistryJson(db),
    };
  });
}

export function claimNextSignalsAdapter(store: EngineStoreHandle, leaseUntil: number, limit: number): readonly SignalRow[] {
  return inImmediateTxn(store, (db) => {
    const locked = reqSqlNum(asSqlRecord(db.query("SELECT cutover_locked FROM runtime_meta WHERE id = 1").get()), "cutover_locked");
    if (locked !== 0) return [];
    const busy = new Set<string>(
      db
        .query("SELECT scope_key, target FROM signals WHERE status = 'leased'")
        .all()
        .map((row) => {
          const r = asSqlRecord(row);
          return partKeyOf(reqSqlStr(r, "scope_key"), reqSqlStr(r, "target"));
        }),
    );
    const candidates = db
      .query(
        "SELECT * FROM signals WHERE status = 'queued' AND deliver_at <= ? ORDER BY CASE priority WHEN 'CONTROL' THEN 0 WHEN 'OPS' THEN 1 ELSE 2 END ASC, deliver_at ASC, id ASC LIMIT ?",
      )
      .all(Date.now(), Math.max(limit * 4, 16))
      .map(decodeSignal);
    const claimed: SignalRow[] = [];
    for (const sig of candidates) {
      if (claimed.length >= limit) break;
      const pk = partKeyOf(sig.scope_key, sig.target);
      if (busy.has(pk)) continue;
      const res = db.run(
        "UPDATE signals SET status = 'leased', leased_until = ?, attempts = attempts + 1 WHERE id = ? AND status = 'queued'",
        [leaseUntil, sig.id],
      );
      if (res.changes === 1) {
        busy.add(pk);
        claimed.push({ ...sig, status: "leased", leased_until: leaseUntil, attempts: sig.attempts + 1 });
      }
    }
    return claimed;
  });
}

export function preDebitPermitBudgetAdapter(store: EngineStoreHandle, permitId: string, units: number): void {
  inImmediateTxn(store, (db) => {
    const res = db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [units, permitId, units]);
    if (res.changes === 0) throw createCapcliError("E_BUDGET_EXHAUSTED", `permit ${permitId} budget exhausted`, "caller");
  });
}

export function stageIoProbeOutboxAdapter(store: EngineStoreHandle, signal: SignalRow): DispatchCycleResult {
  return inImmediateTxn(store, (db) => {
    const parsed = parseSignalTarget(signal.target);
    if (parsed.kind !== "io" || parsed.resourceId === undefined || parsed.op === undefined) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid io probe target ${signal.target}`, "caller");
    }
    const now = Date.now();
    db.run("UPDATE signals SET status = 'committed', leased_until = NULL WHERE id = ?", [signal.id]);
    db.run(
      "INSERT OR IGNORE INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, 0, 'pending', ?)",
      [
        `io_${signal.id}`,
        signal.id,
        signal.permit_id,
        parsed.resourceId,
        parsed.op,
        signal.scope_key,
        signal.payload_ref,
        signal.idempotency_key,
        now,
        now,
      ],
    );
    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
    return { claimed: 1, committed: 1, failed: 0 };
  });
}

export function commitTurnPlanAdapter(store: EngineStoreHandle, plan: TurnCommitPlan): DispatchCycleResult {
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
      } else {
        db.run(
          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, paused_until, retired_at, deleted_at, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, NULL, ?) ON CONFLICT(cell_type, scope_key, partition_key) DO UPDATE SET schema_ver=excluded.schema_ver, state_epoch=excluded.state_epoch, taint=excluded.taint, json_state=excluded.json_state, status='active', deleted_at=NULL, last_ts=excluded.last_ts",
          [cw.cellType, cw.scopeKey, cw.partitionKey, cw.schemaVer, cw.nextEpoch, cw.nextTaint, cw.nextJsonState ?? "null", cw.lastTs],
        );
      }
    }
    for (const c of plan.cancelMatches) {
      const col = c.matchKind === "cancel_key" ? "cancel_key" : "corr_id";
      db.run(`UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND ${col} = ? AND status = 'queued'`, [
        plan.journalRow.scope_key,
        c.matchValue,
      ]);
    }
    for (const child of plan.childSignals) insertSignal(db, child);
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
          plan.journalRow.ingest_ts,
        ],
      );
    }
    if (plan.dedupKeyWrite !== undefined) {
      const d = plan.dedupKeyWrite;
      db.run(
        "INSERT OR IGNORE INTO dedup_keys (cell_type, scope_key, partition_key, idempotency_key, signal_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
        [d.cellType, d.scopeKey, d.partitionKey, d.idempotencyKey, d.signalId, d.expiresAt],
      );
    }
    insertJournal(db, plan.journalRow);
    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
    return { claimed: 1, committed: plan.terminalStatus === "committed" ? 1 : 0, failed: plan.terminalStatus === "dlq" ? 1 : 0 };
  });
}

export function commitTurnFaultPlanAdapter(store: EngineStoreHandle, plan: TurnFaultPlan): DispatchCycleResult {
  return inImmediateTxn(store, (db) => {
    db.run("UPDATE signals SET status = ?, deliver_at = ?, leased_until = NULL WHERE id = ?", [
      plan.nextSignalStatus,
      plan.nextDeliverAt,
      plan.signalId,
    ]);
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
    insertJournal(db, plan.journalRow);
    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
    return { claimed: 1, committed: 0, failed: 1 };
  });
}

export function insertDeniedJournalAdapter(store: EngineStoreHandle, row: Omit<JournalRow, "seq">): void {
  inImmediateTxn(store, (db) => insertJournal(db, row));
}

export function readJournalByCorrAdapter(store: EngineStoreHandle, corrId: string): readonly JournalRow[] {
  return withRoDb(store, (db) => db.query("SELECT * FROM journal WHERE corr_id = ? ORDER BY seq ASC").all(corrId).map(decodeJournal));
}

export function reclaimExpiredLeasesAdapter(store: EngineStoreHandle, nowMs: number): number {
  return inImmediateTxn(store, (db) => {
    let reclaimed = db.run(
      "UPDATE signals SET status = 'queued', leased_until = NULL WHERE status = 'leased' AND leased_until IS NOT NULL AND leased_until <= ?",
      [nowMs],
    ).changes;
    const stuckIo = db
      .query("SELECT id, resource_id, op FROM io_outbox WHERE status = 'in_flight' AND leased_until IS NOT NULL AND leased_until <= ?")
      .all(nowMs);
    if (stuckIo.length > 0) {
      const regRaw = activeRegistryJson(db);
      const reg = regRaw !== null ? parseRegistryJsonCore(regRaw) : null;
      for (const row of stuckIo) {
        const r = asSqlRecord(row);
        const delivery = reg?.resources[reqSqlStr(r, "resource_id")]?.operations[reqSqlStr(r, "op")]?.delivery;
        reclaimed +=
          delivery === "at_most_once"
            ? db.run("UPDATE io_outbox SET status = 'ambiguous', error_code = 'E_IO_AMBIGUOUS', leased_until = NULL WHERE id = ?", [
                reqSqlStr(r, "id"),
              ]).changes
            : db.run("UPDATE io_outbox SET status = 'pending', leased_until = NULL WHERE id = ?", [reqSqlStr(r, "id")]).changes;
      }
    }
    return reclaimed;
  });
}

export function replayDlqSignalAdapter(store: EngineStoreHandle, signalId: string, dryRun: boolean): AdmissionEmitResult {
  return inImmediateTxn(store, (db) => {
    const row = db
      .query("SELECT id, corr_id FROM signals WHERE status = 'dlq' AND (id = ? OR target = ?) ORDER BY deliver_at DESC LIMIT 1")
      .get(signalId, signalId);
    if (row === null) throw createCapcliError("E_CONTRACT_VIOLATION", `dlq signal not found ${signalId}`, "caller");
    const r = asSqlRecord(row);
    const id = reqSqlStr(r, "id");
    if (!dryRun) {
      db.run("UPDATE signals SET status = 'queued', attempts = 0, leased_until = NULL, deliver_at = ? WHERE id = ? AND status = 'dlq'", [
        Date.now(),
        id,
      ]);
      db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
    }
    return { signal_id: id, corr_id: reqSqlStr(r, "corr_id"), state_modified: !dryRun, deduplicated: false };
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

export async function readWaitSignalStatusAdapter(store: EngineStoreHandle, corrId: string, timeoutMs: number): Promise<WaitStatus> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = withRoDb(store, (db) =>
      db
        .query("SELECT status, deliver_at FROM signals WHERE corr_id = ?")
        .all(corrId)
        .map((row) => asSqlRecord(row)),
    );
    if (rows.length === 0) return "settled";
    if (rows.some((r) => reqSqlStr(r, "status") === "ambiguous")) return "parked_gate";
    if (rows.every((r) => TERMINAL_SIGNAL_STATUSES.has(reqSqlStr(r, "status")))) return "settled";
    const now = Date.now();
    if (
      !rows.some((r) => reqSqlStr(r, "status") === "leased") &&
      rows.filter((r) => reqSqlStr(r, "status") === "queued").every((r) => reqSqlNum(r, "deliver_at") > now + 250)
    ) {
      return "parked_backoff";
    }
    if (now >= deadline) return "timeout";
    await Bun.sleep(25);
  }
}

export function claimPendingIoOutboxIdsAdapter(store: EngineStoreHandle, nowMs: number, limit: number): readonly string[] {
  return inImmediateTxn(store, (db) => {
    const ids = db
      .query("SELECT id FROM io_outbox WHERE status = 'pending' AND deliver_at <= ? ORDER BY deliver_at ASC, id ASC LIMIT ?")
      .all(nowMs, limit)
      .map((r) => reqSqlStr(asSqlRecord(r), "id"));
    const claimed: string[] = [];
    for (const id of ids) {
      const res = db.run(
        "UPDATE io_outbox SET status = 'in_flight', attempts = attempts + 1, leased_until = ? WHERE id = ? AND status = 'pending'",
        [nowMs + IO_LEASE_MS, id],
      );
      if (res.changes === 1) claimed.push(id);
    }
    return claimed;
  });
}

export function readIoOutboxItemAdapter(store: EngineStoreHandle, outboxId: string): IoOutboxQuotaRecord {
  return withRoDb(store, (db) => {
    const raw = db.query("SELECT * FROM io_outbox WHERE id = ? LIMIT 1").get(outboxId);
    if (raw === null) throw createCapcliError("E_CONTRACT_VIOLATION", `io_outbox ${outboxId} not found`, "engine");
    const r = asSqlRecord(raw);
    const resourceId = reqSqlStr(r, "resource_id");
    const signalId = reqSqlStr(r, "signal_id");
    const storedPermit = optSqlStr(r, "permit_id") ?? "";
    const sigPermitRow = storedPermit.length === 0 ? db.query("SELECT permit_id FROM signals WHERE id = ? LIMIT 1").get(signalId) : null;
    const now = Date.now();
    return {
      row: {
        id: reqSqlStr(r, "id"),
        signal_id: signalId,
        resource_id: resourceId,
        op: reqSqlStr(r, "op"),
        scope_key: reqSqlStr(r, "scope_key"),
        req_json: reqSqlStr(r, "req_json"),
        reply_to: reqSqlStr(r, "reply_to"),
        idempotency_key: reqSqlStr(r, "idempotency_key"),
        deliver_at: reqSqlNum(r, "deliver_at"),
        attempts: reqSqlNum(r, "attempts"),
        status: reqSqlStr(r, "status") as IoOutboxStatus,
      },
      permitId: storedPermit.length > 0 ? storedPermit : sigPermitRow !== null ? reqSqlStr(asSqlRecord(sigPermitRow), "permit_id") : "",
      minCount: countQuery(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND created_at >= ?", resourceId, now - 60_000),
      monthCount: countQuery(
        db,
        "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND created_at >= ?",
        resourceId,
        now - 30 * DAY_MS,
      ),
    };
  });
}

export function markIoOutboxResultAdapter(store: EngineStoreHandle, outboxId: string, result: IoExecutionResult): void {
  inImmediateTxn(store, (db) => {
    const raw = db.query("SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ? LIMIT 1").get(outboxId);
    if (raw === null) return;
    const r = asSqlRecord(raw);
    const nextStatus = result.status === "retry" ? "pending" : result.status;
    db.run(
      "UPDATE io_outbox SET status = ?, deliver_at = COALESCE(?, deliver_at), leased_until = NULL, http_status = ?, error_code = ? WHERE id = ?",
      [nextStatus, result.next_deliver_at ?? null, result.http_status ?? null, result.error_code ?? null, outboxId],
    );
    const replyTo = reqSqlStr(r, "reply_to");
    if (result.status !== "retry" && replyTo.length > 0) {
      enqueueReply(
        db,
        outboxId,
        reqSqlStr(r, "scope_key"),
        replyTo,
        reqSqlStr(r, "signal_id"),
        result.reply_payload ?? { ok: result.status === "done" },
        "ioreply",
      );
    }
    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
  });
}

export function reconcileAmbiguousIoAdapter(store: EngineStoreHandle, input: ReconcileIoInput, normalizedReply: IoReply): boolean {
  return inImmediateTxn(store, (db) => {
    const raw = db
      .query("SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ? AND status = 'ambiguous' LIMIT 1")
      .get(input.ioId);
    if (raw === null) return false;
    const r = asSqlRecord(raw);
    db.run("UPDATE io_outbox SET status = ?, leased_until = NULL WHERE id = ? AND status = 'ambiguous'", [
      input.resolution === "ok" ? "done" : "failed",
      input.ioId,
    ]);
    const replyTo = reqSqlStr(r, "reply_to");
    if (replyTo.length > 0)
      enqueueReply(db, input.ioId, reqSqlStr(r, "scope_key"), replyTo, reqSqlStr(r, "signal_id"), normalizedReply, "reconcile");
    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
    return true;
  });
}

export function executeReadonlyViewQueryAdapter(
  store: EngineStoreHandle,
  sql: string,
  params: JcsObject,
  limit: number,
  afterKey?: string,
  cutKey?: string,
): ReadonlyViewRows {
  return withRoDb(store, (db) => {
    const readEpoch = reqSqlNum(asSqlRecord(db.query("SELECT write_seq FROM runtime_meta WHERE id = 1").get()), "write_seq");
    const binds: Record<string, string | number | boolean | null> = {};
    for (const m of sql.matchAll(/:([a-zA-Z_][a-zA-Z0-9_]*)/g)) {
      const name = m[1];
      if (name === undefined || Object.hasOwn(binds, `:${name}`)) continue;
      if (name === "cursor") binds[`:${name}`] = afterKey ?? null;
      else if (name === "limit") binds[`:${name}`] = limit + 1;
      else if (name === "cut_key") binds[`:${name}`] = cutKey ?? null;
      else {
        const v = params[name];
        binds[`:${name}`] = v === undefined ? null : (v as string | number | boolean | null);
      }
    }
    const items = db
      .query(sql)
      .all(binds)
      .map((row) => asSqlRecord(row) as JcsObject);
    return { items, readEpoch, staleSnapshot: false };
  });
}

export function readPrometheusSnapshotAdapter(store: EngineStoreHandle): PrometheusSnapshot {
  const walPath = `${store.dbPath}-wal`;
  return withRoDb(store, (db) => ({
    quarantined_cells: countQuery(db, "SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL"),
    dlq_depth: countQuery(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'"),
    ambiguous_io: countQuery(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'"),
    wal_bytes: existsSync(walPath) ? statSync(walPath).size : 0,
    free_disk_pct: readFreeDiskPctAdapter(store.dbPath),
    secret_leaks: countQuery(db, "SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'"),
  }));
}

export function readColdJournalRowsAdapter(store: EngineStoreHandle, cutoffTs: number): readonly JournalRow[] {
  const hotCutoff = cutoffTs - DEFAULT_SYSTEM_LIMITS.max_journal_hot_days * DAY_MS;
  return withRoDb(store, (db) =>
    db.query("SELECT * FROM journal WHERE ingest_ts < ? ORDER BY seq ASC LIMIT 1000").all(hotCutoff).map(decodeJournal),
  );
}

export function deleteArchivedJournalRowsAdapter(store: EngineStoreHandle, maxSeq: number): number {
  return inImmediateTxn(store, (db) => db.run("DELETE FROM journal WHERE seq <= ?", [maxSeq]).changes);
}

export function sweepLifecycleRowsAdapter(store: EngineStoreHandle, nowMs: number): Omit<LifecycleSweepResult, "archivedJournalRows"> {
  return inImmediateTxn(store, (db) => {
    db.run("DELETE FROM dedup_keys WHERE expires_at <= ?", [nowMs]);
    const tombstonesDeleted = db.run("DELETE FROM cells WHERE deleted_at IS NOT NULL AND deleted_at <= ?", [
      nowMs - FROZEN_LIMITS.TOMBSTONE_GRACE_MS,
    ]).changes;
    const blobsDeleted = db.run("DELETE FROM blobs WHERE created_at <= ? AND sha256 NOT IN (SELECT sha256 FROM blob_refs)", [
      nowMs - FROZEN_LIMITS.BLOB_GC_GRACE_MS,
    ]).changes;
    return { tombstonesDeleted, blobsDeleted };
  });
}

export function vacuumBackupAdapter(store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const snapshotId = `snap_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const filePath = resolve(destDir, `${snapshotId}.db`);
  withRwDb(store, (db) => db.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`));
  return { snapshotId, filePath };
}

export function restoreSnapshotFileAdapter(dbPath: string, snapshotPath: string): void {
  if (!existsSync(snapshotPath)) throw createCapcliError("E_CONTRACT_VIOLATION", `snapshot not found ${snapshotPath}`, "caller");
  const SqliteDb: typeof Database = Database;
  const check = new SqliteDb(snapshotPath, { readonly: true });
  try {
    const row = check.query("PRAGMA integrity_check").get();
    if (reqSqlStr(asSqlRecord(row), "integrity_check") !== "ok")
      throw createCapcliError("E_SCHEMA_DRIFT", "snapshot failed integrity_check", "caller");
  } finally {
    check.close();
  }
  const tmp = `${dbPath}.restore.${crypto.randomUUID()}.tmp`;
  copyFileSync(snapshotPath, tmp);
  for (const suffix of ["-wal", "-shm"]) {
    try {
      unlinkSync(`${dbPath}${suffix}`);
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
    }
  }
  renameSync(tmp, dbPath);
}

export function readAttentionSnapshotAdapter(store: EngineStoreHandle, scopeKey: string): AttentionSnapshot {
  const scoped = scopeKey !== "*";
  const sc = scoped ? " AND scope_key = ?" : "";
  const p = scoped ? [scopeKey] : [];
  return withRoDb(store, (db) => ({
    quarantined: countQuery(db, `SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL${sc}`, ...p),
    dlq: countQuery(db, `SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'${sc}`, ...p),
    ambiguousIo: countQuery(db, `SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'${sc}`, ...p),
    awaitingApproval: countQuery(
      db,
      `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND status = 'active' AND json_extract(json_state, '$.status') = 'awaiting_approval'${sc}`,
      ...p,
    ),
  }));
}
