import {
  CELL_STATUSES,
  DiagCode,
  IO_OUTBOX_STATUSES,
  JOURNAL_OUTCOMES,
  PRINCIPALS,
  SIGNAL_PRIORITIES,
  SIGNAL_STATUSES,
  TAINT_VALUES,
  decodeStruct,
} from "@capcli/protocol";
import type { CellRow, IoOutboxRow, JournalRow, PermitRow, SignalRow } from "./store.types.js";
import type { CellSqlRow, IoOutboxSqlRow, JournalSqlRow, PermitSqlRow, SignalSqlRow } from "./store.types.js";

const rowOpts = (label: string) => ({ label, code: DiagCode.E_SCHEMA_DRIFT, culprit: "engine" as const });

export function decodePermitRow(row: PermitSqlRow): PermitRow {
  return decodeStruct(
    row,
    {
      id: { kind: "string" },
      root_id: { kind: "string" },
      token_hash: { kind: "string" },
      principal: { kind: "enum", values: PRINCIPALS },
      taint: { kind: "enum", values: TAINT_VALUES },
      scope_key: { kind: "string" },
      rights_json: { kind: "string" },
      webhook_resource: { kind: "string", nullable: true },
      turn_budget: { kind: "int" },
      paused_until: { kind: "int", nullable: true },
      expires_at: { kind: "int", nullable: true },
      revoked_at: { kind: "int", nullable: true },
    },
    rowOpts("corrupt permit row"),
  );
}

export function decodeCellRow(row: CellSqlRow): CellRow {
  return decodeStruct(
    row,
    {
      cell_type: { kind: "string" },
      scope_key: { kind: "string" },
      partition_key: { kind: "string" },
      schema_ver: { kind: "int" },
      state_epoch: { kind: "int" },
      taint: { kind: "enum", values: TAINT_VALUES },
      json_state: { kind: "string" },
      status: { kind: "enum", values: CELL_STATUSES },
      paused_until: { kind: "int", nullable: true },
      retired_at: { kind: "int", nullable: true },
      deleted_at: { kind: "int", nullable: true },
      last_ts: { kind: "int" },
    },
    rowOpts("corrupt cell row"),
  );
}

export function decodeSignalRow(row: SignalSqlRow): SignalRow {
  const decoded = decodeStruct(
    row,
    {
      id: { kind: "string" },
      target: { kind: "string" },
      target_cell: { kind: "string", nullable: true },
      partition_key: { kind: "string", nullable: true, optional: true },
      payload_ref: { kind: "string" },
      permit_id: { kind: "string" },
      root_id: { kind: "string" },
      scope_key: { kind: "string" },
      corr_id: { kind: "string" },
      causation_id: { kind: "string", nullable: true },
      cancel_key: { kind: "string", nullable: true },
      deliver_at: { kind: "int" },
      idempotency_key: { kind: "string" },
      priority: { kind: "enum", values: SIGNAL_PRIORITIES },
      schema_ver: { kind: "int" },
      precondition_json: { kind: "string", nullable: true },
      taint: { kind: "enum", values: TAINT_VALUES },
      attempts: { kind: "int" },
      leased_until: { kind: "int", nullable: true },
      status: { kind: "enum", values: SIGNAL_STATUSES },
      audit_meta_json: { kind: "string", nullable: true },
    },
    rowOpts("corrupt signal row"),
  );
  return { ...decoded, partition_key: decoded.partition_key ?? null };
}

export function decodeJournalRow(row: JournalSqlRow): JournalRow {
  return decodeStruct(
    row,
    {
      seq: { kind: "int" },
      turn_id: { kind: "string" },
      signal_id: { kind: "string" },
      corr_id: { kind: "string" },
      target: { kind: "string" },
      cell_type: { kind: "string" },
      partition_key: { kind: "string" },
      scope_key: { kind: "string" },
      permit_id: { kind: "string" },
      audit_meta_json: { kind: "string", nullable: true },
      input_json: { kind: "string" },
      pre_state_json: { kind: "string", nullable: true },
      prefetched_json: { kind: "string", nullable: true },
      ctx_ts: { kind: "int" },
      outcome: { kind: "enum", values: JOURNAL_OUTCOMES },
      duration_ms: { kind: "int" },
      attempts: { kind: "int" },
      budget_spent: { kind: "int" },
      error_code: { kind: "string", nullable: true },
      state_diff_json: { kind: "string", nullable: true },
      effects_json: { kind: "string" },
      logs_json: { kind: "string" },
      ingest_ts: { kind: "int" },
      commit_seq: { kind: "int", nullable: true },
      state_epoch: { kind: "int" },
      schema_ver: { kind: "int" },
      taint: { kind: "enum", values: TAINT_VALUES },
      deleted_at: { kind: "int", nullable: true },
      post_state_zst: {
        kind: "custom",
        nullable: true,
        decode: (value, label, fail) => (value instanceof Uint8Array ? value : fail(`${label} must be blob`)),
      },
    },
    rowOpts("corrupt journal row"),
  );
}

export function decodeIoOutboxRow(row: IoOutboxSqlRow): IoOutboxRow {
  return decodeStruct(
    row,
    {
      id: { kind: "string" },
      signal_id: { kind: "string" },
      permit_id: { kind: "string" },
      resource_id: { kind: "string" },
      op: { kind: "string" },
      scope_key: { kind: "string" },
      req_json: { kind: "string" },
      reply_to: { kind: "string" },
      idempotency_key: { kind: "string" },
      deliver_at: { kind: "int" },
      attempts: { kind: "int" },
      leased_until: { kind: "int", nullable: true },
      http_status: { kind: "int", nullable: true },
      error_code: { kind: "string", nullable: true },
      created_at: { kind: "int" },
      status: { kind: "enum", values: IO_OUTBOX_STATUSES },
    },
    rowOpts("corrupt io_outbox row"),
  );
}
