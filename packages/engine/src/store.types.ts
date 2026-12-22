import type {
  CellStatus,
  IoOutboxStatus,
  JournalOutcome,
  Principal,
  SignalPriority,
  SignalRecord,
  SignalStatus,
  Taint,
} from "@capcli/protocol";

export interface CellRow {
  readonly cell_type: string;
  readonly scope_key: string;
  readonly partition_key: string;
  readonly schema_ver: number;
  readonly state_epoch: number;
  readonly taint: Taint;
  readonly json_state: string;
  readonly status: CellStatus;
  readonly paused_until: number | null;
  readonly retired_at: number | null;
  readonly deleted_at: number | null;
  readonly last_ts: number;
}

export interface SignalRow extends Omit<SignalRecord, "precondition"> {
  readonly target_cell: string | null;
  readonly precondition_json: string | null;
  readonly attempts: number;
  readonly leased_until: number | null;
  readonly status: SignalStatus;
  readonly audit_meta_json: string | null;
  readonly partition_key?: string | null | undefined;
}

export interface SignalInsert extends Omit<SignalRow, "attempts" | "leased_until"> {
  readonly attempts?: number | undefined;
  readonly leased_until?: number | null | undefined;
}

export interface IoOutboxRow {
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
  readonly status: IoOutboxStatus;
}

export interface IoOutboxInsert extends Omit<IoOutboxRow, "attempts" | "status" | "leased_until" | "http_status" | "error_code"> {
  readonly status: IoOutboxStatus;
}

export interface BlobRefRow {
  readonly sha256: string;
  readonly scope_key: string;
  readonly ref_kind: string;
  readonly ref_id: string;
}

export interface PermitRow {
  readonly id: string;
  readonly root_id: string;
  readonly token_hash: string;
  readonly principal: Principal;
  readonly taint: Taint;
  readonly scope_key: string;
  readonly rights_json: string;
  readonly webhook_resource: string | null;
  readonly turn_budget: number;
  readonly paused_until: number | null;
  readonly expires_at: number | null;
  readonly revoked_at: number | null;
}

export interface JournalRow {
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
  readonly outcome: JournalOutcome;
  readonly duration_ms: number;
  readonly attempts: number;
  readonly budget_spent: number;
  readonly error_code: string | null;
  readonly state_diff_json: string | null;
  readonly effects_json: string;
  readonly logs_json: string;
  readonly ingest_ts: number;
}

export type JournalInsert = Omit<JournalRow, "seq">;

export const SIGNAL_PRIORITIES: readonly SignalPriority[] = ["CONTROL", "OPS", "WORK"];

export interface SchemaStateCore {
  readonly userVersion: number;
  readonly tableCount: number;
  readonly schemaSql: readonly string[];
}

export interface MigrationStepCore {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly statements: readonly string[];
  readonly updates?: readonly { readonly sql: string; readonly params: readonly (string | number | null)[] }[] | undefined;
}

export interface MigrationPlanCore {
  readonly kind: "fresh" | "current" | "migrate";
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly steps: readonly MigrationStepCore[];
}
