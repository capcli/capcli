import {
  CELL_STATUSES,
  type CellStatus,
  DiagCode,
  IO_OUTBOX_STATUSES,
  type IoOutboxStatus,
  JOURNAL_OUTCOMES,
  PRINCIPALS,
  type Principal,
  SIGNAL_PRIORITIES,
  SIGNAL_STATUSES,
  type SignalPriority,
  type SignalStatus,
  type SqlScalar,
  TAINT_VALUES,
  type Taint,
  createCapcliError,
  pickOneOf,
} from "@capcli/protocol";
import type { CellSqlRow, IoOutboxSqlRow, JournalSqlRow, PermitSqlRow, SignalSqlRow } from "./store.types.js";
import type { CellRow, IoOutboxRow, JournalRow, PermitRow, SignalRow } from "./store.types.js";

export const reqEnumCore = <T extends string>(values: readonly T[], v: string, label: string): T => {
  const hit = pickOneOf(values, v);
  if (hit === undefined) throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `corrupt ${label} ${v}`, culprit: "engine" });
  return hit;
};
const reqTaint = (v: string): Taint => reqEnumCore(TAINT_VALUES, v, "taint");
const reqPrincipal = (v: string): Principal => reqEnumCore(PRINCIPALS, v, "principal");
const reqCellStatus = (v: string): CellStatus => reqEnumCore(CELL_STATUSES, v, "cell status");
const reqSignalStatus = (v: string): SignalStatus => reqEnumCore(SIGNAL_STATUSES, v, "signal status");
const reqOutboxStatus = (v: string): IoOutboxStatus => reqEnumCore(IO_OUTBOX_STATUSES, v, "io_outbox status");
export const reqSignalPriority = (v: string): SignalPriority => reqEnumCore(SIGNAL_PRIORITIES, v, "signal priority");

export function decodePermitRow(row: PermitSqlRow): PermitRow {
  return {
    id: row.id,
    root_id: row.root_id,
    token_hash: row.token_hash,
    principal: reqPrincipal(row.principal),
    taint: reqTaint(row.taint),
    scope_key: row.scope_key,
    rights_json: row.rights_json,
    webhook_resource: row.webhook_resource,
    turn_budget: row.turn_budget,
    paused_until: row.paused_until,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
  };
}

export function decodeCellRow(row: CellSqlRow): CellRow {
  return {
    cell_type: row.cell_type,
    scope_key: row.scope_key,
    partition_key: row.partition_key,
    schema_ver: row.schema_ver,
    state_epoch: row.state_epoch,
    taint: reqTaint(row.taint),
    json_state: row.json_state,
    status: reqCellStatus(row.status),
    paused_until: row.paused_until,
    retired_at: row.retired_at,
    deleted_at: row.deleted_at,
    last_ts: row.last_ts,
  };
}

export function decodeSignalRow(row: SignalSqlRow): SignalRow {
  return {
    id: row.id,
    target: row.target,
    target_cell: row.target_cell,
    partition_key: (row as { partition_key?: string | null }).partition_key ?? null,
    payload_ref: row.payload_ref,
    permit_id: row.permit_id,
    root_id: row.root_id,
    scope_key: row.scope_key,
    corr_id: row.corr_id,
    causation_id: row.causation_id,
    cancel_key: row.cancel_key,
    deliver_at: row.deliver_at,
    idempotency_key: row.idempotency_key,
    priority: reqSignalPriority(row.priority),
    schema_ver: row.schema_ver,
    precondition_json: row.precondition_json,
    taint: reqTaint(row.taint),
    attempts: row.attempts,
    leased_until: row.leased_until,
    status: reqSignalStatus(row.status),
    audit_meta_json: row.audit_meta_json,
  };
}

export function decodeJournalRow(row: JournalSqlRow): JournalRow {
  const outcome = reqEnumCore(JOURNAL_OUTCOMES, row.outcome, "journal outcome");
  return {
    seq: row.seq,
    turn_id: row.turn_id,
    signal_id: row.signal_id,
    corr_id: row.corr_id,
    target: row.target,
    cell_type: row.cell_type,
    partition_key: row.partition_key,
    scope_key: row.scope_key,
    permit_id: row.permit_id,
    audit_meta_json: row.audit_meta_json,
    input_json: row.input_json,
    pre_state_json: row.pre_state_json,
    prefetched_json: row.prefetched_json,
    ctx_ts: row.ctx_ts,
    outcome,
    duration_ms: row.duration_ms,
    attempts: row.attempts,
    budget_spent: row.budget_spent,
    error_code: row.error_code,
    state_diff_json: row.state_diff_json,
    effects_json: row.effects_json,
    logs_json: row.logs_json,
    ingest_ts: row.ingest_ts,
  };
}

export function decodeIoOutboxRow(row: IoOutboxSqlRow): IoOutboxRow {
  return {
    id: row.id,
    signal_id: row.signal_id,
    permit_id: row.permit_id,
    resource_id: row.resource_id,
    op: row.op,
    scope_key: row.scope_key,
    req_json: row.req_json,
    reply_to: row.reply_to,
    idempotency_key: row.idempotency_key,
    deliver_at: row.deliver_at,
    attempts: row.attempts,
    leased_until: row.leased_until,
    http_status: row.http_status,
    error_code: row.error_code,
    created_at: row.created_at,
    status: reqOutboxStatus(row.status),
  };
}

export function reqSqlStr(v: SqlScalar | undefined, key?: string): string {
  if (typeof v !== "string")
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `corrupt sqlite text column${key === undefined ? "" : ` ${key}`}`,
      culprit: "engine",
    });
  return v;
}

export function reqSqlNum(v: SqlScalar | undefined, key?: string): number {
  if (typeof v !== "number" || !Number.isFinite(v))
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `corrupt sqlite numeric column${key === undefined ? "" : ` ${key}`}`,
      culprit: "engine",
    });
  return v;
}

export function reqSqlBlob(v: SqlScalar | undefined, key?: string): Uint8Array {
  if (!(v instanceof Uint8Array))
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `corrupt sqlite blob column${key === undefined ? "" : ` ${key}`}`,
      culprit: "engine",
    });
  return v;
}
