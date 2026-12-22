import {
  CELL_STATUSES,
  CHANGE_CLASSES,
  type CellStatus,
  type ChangeClass,
  IO_OUTBOX_STATUSES,
  type IoOutboxStatus,
  JOURNAL_OUTCOMES,
  PENDING_APPLY_STATUSES,
  PRINCIPALS,
  type PendingApplyRow,
  type PendingApplyStatus,
  type Principal,
  RUNTIME_ENVS,
  type RuntimeEnv,
  SIGNAL_STATUSES,
  type SignalPriority,
  type SignalStatus,
  type SqlScalar,
  TAINT_VALUES,
  type Taint,
  createCapcliError,
  pickOneOf,
} from "@capcli/protocol";
import type { CellSqlRow, IoOutboxSqlRow, JournalSqlRow, PendingApplySqlRow, PermitSqlRow, SignalSqlRow } from "./sqlite-row.types.js";
import type { CellRow, IoOutboxRow, JournalRow, PermitRow, SignalRow } from "./store.types.js";
import { SIGNAL_PRIORITIES } from "./store.types.js";

const enumOf = <T extends string>(values: readonly T[], v: string, label: string): T => {
  const hit = pickOneOf(values, v);
  if (hit === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt ${label} ${v}`, "engine");
  return hit;
};
const reqTaint = (v: string): Taint => enumOf(TAINT_VALUES, v, "taint");
const reqPrincipal = (v: string): Principal => enumOf(PRINCIPALS, v, "principal");
const reqCellStatus = (v: string): CellStatus => enumOf(CELL_STATUSES, v, "cell status");
const reqSignalStatus = (v: string): SignalStatus => enumOf(SIGNAL_STATUSES, v, "signal status");
const reqOutboxStatus = (v: string): IoOutboxStatus => enumOf(IO_OUTBOX_STATUSES, v, "io_outbox status");
const reqPendingApplyStatus = (v: string): PendingApplyStatus => enumOf(PENDING_APPLY_STATUSES, v, "pending_applies status");
const reqRuntimeEnv = (v: string): RuntimeEnv => enumOf(RUNTIME_ENVS, v, "env");
const reqChangeClass = (v: string): ChangeClass => enumOf(CHANGE_CLASSES, v, "change_class");
export const reqSignalPriority = (v: string): SignalPriority => enumOf(SIGNAL_PRIORITIES, v, "signal priority");

export const reqSqlStr = (v: SqlScalar): string => {
  if (typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", "corrupt sqlite text column", "engine");
  return v;
};

export const optSqlStr = (v: SqlScalar): string | null => {
  if (v !== null && typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", "corrupt sqlite text column", "engine");
  return v;
};

export const reqSqlNum = (v: SqlScalar): number => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt sqlite numeric column", "engine");
  return v;
};

export const optSqlNum = (v: SqlScalar): number | null => {
  if (v !== null && (typeof v !== "number" || !Number.isFinite(v)))
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt sqlite numeric column", "engine");
  return v;
};

export const reqSqlBlob = (v: SqlScalar): Uint8Array => {
  if (!(v instanceof Uint8Array)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt sqlite blob column", "engine");
  return v;
};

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
  const outcome = enumOf(JOURNAL_OUTCOMES, row.outcome, "journal outcome");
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

export function decodePendingApplyRow(row: PendingApplySqlRow): PendingApplyRow {
  return {
    id: row.id,
    root_id: row.root_id,
    bundle_sha256: row.bundle_sha256,
    base_bundle_sha: row.base_bundle_sha,
    env: reqRuntimeEnv(row.env),
    change_class: reqChangeClass(row.change_class),
    proposed_by: row.proposed_by,
    created_at: row.created_at,
    status: reqPendingApplyStatus(row.status),
  };
}
