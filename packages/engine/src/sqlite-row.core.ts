import {
  CELL_STATUSES,
  CHANGE_CLASSES,
  IO_OUTBOX_STATUSES,
  JOURNAL_OUTCOMES,
  PENDING_APPLY_STATUSES,
  PRINCIPALS,
  RUNTIME_ENVS,
  SIGNAL_STATUSES,
  TAINT_VALUES,
  type CellStatus,
  type ChangeClass,
  type IoOutboxStatus,
  type PendingApplyRow,
  type PendingApplyStatus,
  type Principal,
  type RuntimeEnv,
  type SignalPriority,
  type SignalStatus,
  type Taint,
  createCapcliError,
} from "@capcli/protocol";
import type { CellRow, IoOutboxRow, JournalRow, PermitRow, SignalRow } from "./store.types";
import { SIGNAL_PRIORITIES } from "./store.types";

export type SqlScalar = string | number | bigint | Uint8Array | null;
export type SqlParams = SqlScalar;

/** Single-row COUNT(*) result shape shared by all count queries. */
export interface CountSqlRow {
  readonly cnt: number;
}

/** Minimal `{ id, corr_id }` projection used by admission / DLQ lookups. */
export interface CorrIdSqlRow {
  readonly id: string;
  readonly corr_id: string;
}

/** `{ id }` projection over distinct live cell types. */
export type IdSqlRow = { readonly id: string };

export function decodeCountRow(row: CountSqlRow | null): number {
  return row === null ? 0 : row.cnt;
}

export interface PermitSqlRow {
  readonly id: string;
  readonly root_id: string;
  readonly token_hash: string;
  readonly principal: string;
  readonly taint: string;
  readonly scope_key: string;
  readonly rights_json: string;
  readonly webhook_resource: string | null;
  readonly turn_budget: number;
  readonly paused_until: number | null;
  readonly expires_at: number | null;
  readonly revoked_at: number | null;
}

export interface CellSqlRow {
  readonly cell_type: string;
  readonly scope_key: string;
  readonly partition_key: string;
  readonly schema_ver: number;
  readonly state_epoch: number;
  readonly taint: string;
  readonly json_state: string;
  readonly status: string;
  readonly paused_until: number | null;
  readonly retired_at: number | null;
  readonly deleted_at: number | null;
  readonly last_ts: number;
}

export interface SignalSqlRow {
  readonly id: string;
  readonly target: string;
  readonly target_cell: string | null;
  readonly payload_ref: string;
  readonly permit_id: string;
  readonly root_id: string;
  readonly scope_key: string;
  readonly corr_id: string;
  readonly causation_id: string | null;
  readonly cancel_key: string | null;
  readonly deliver_at: number;
  readonly idempotency_key: string;
  readonly priority: string;
  readonly schema_ver: number;
  readonly precondition_json: string | null;
  readonly taint: string;
  readonly attempts: number;
  readonly leased_until: number | null;
  readonly status: string;
  readonly audit_meta_json: string | null;
}

export interface JournalSqlRow {
  readonly seq: number;
  readonly turn_id: string;
  readonly signal_id: string;
  readonly corr_id: string;
  readonly target: string;
  readonly cell_type: string;
  readonly partition_key: string;
  readonly scope_key: string;
  readonly permit_id: string;
  readonly audit_meta_json: string | null;
  readonly input_json: string;
  readonly pre_state_json: string | null;
  readonly prefetched_json: string | null;
  readonly ctx_ts: number;
  readonly outcome: string;
  readonly duration_ms: number;
  readonly attempts: number;
  readonly budget_spent: number;
  readonly error_code: string | null;
  readonly state_diff_json: string | null;
  readonly effects_json: string;
  readonly logs_json: string;
  readonly ingest_ts: number;
}

export interface IoOutboxSqlRow {
  readonly id: string;
  readonly signal_id: string;
  readonly permit_id: string;
  readonly resource_id: string;
  readonly op: string;
  readonly scope_key: string;
  readonly req_json: string;
  readonly reply_to: string;
  readonly idempotency_key: string;
  readonly deliver_at: number;
  readonly attempts: number;
  readonly leased_until: number | null;
  readonly http_status: number | null;
  readonly error_code: string | null;
  readonly created_at: number;
  readonly status: string;
}

export interface BlobSqlRow {
  readonly sha256: string;
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly created_at: number;
}

export interface BlobScopeSqlRow {
  readonly scope_key: string;
}

export interface PendingApplySqlRow {
  readonly id: string;
  readonly root_id: string;
  readonly bundle_sha256: string;
  readonly base_bundle_sha: string | null;
  readonly env: string;
  readonly change_class: string;
  readonly proposed_by: string;
  readonly created_at: number;
  readonly status: string;
}

const enumOf = <T extends string>(values: readonly T[], v: string, label: string): T => {
  const hit = values.find((x) => x === v);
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
const reqPriority = (v: string): SignalPriority => enumOf(SIGNAL_PRIORITIES, v, "signal priority");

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

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Pure base64 encoding (used by pure cores that must not import node:crypto). */
export function encodeBase64PureCore(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = i + 1 < bytes.byteLength ? (bytes[i + 1] ?? 0) : 0;
    const b2 = i + 2 < bytes.byteLength ? (bytes[i + 2] ?? 0) : 0;
    const has1 = i + 1 < bytes.byteLength;
    const has2 = i + 2 < bytes.byteLength;
    out += B64_ALPHABET[b0 >> 2] ?? "";
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (has1 ? b1 >> 4 : 0)] ?? "";
    out += has1 ? (B64_ALPHABET[((b1 & 0x0f) << 2) | (has2 ? b2 >> 6 : 0)] ?? "") : "=";
    out += has2 ? (B64_ALPHABET[b2 & 0x3f] ?? "") : "=";
  }
  return out;
}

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
    priority: reqPriority(row.priority),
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
  const outcome = JOURNAL_OUTCOMES.find((o) => o === row.outcome);
  if (outcome === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt journal outcome", "engine");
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
