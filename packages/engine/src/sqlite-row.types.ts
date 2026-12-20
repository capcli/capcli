export type SqlScalar = string | number | bigint | Uint8Array | null;
export type SqlParams = SqlScalar;

export interface DbSession {
  readonly run: (sql: string, params?: readonly SqlParams[]) => { readonly changes: number };
  readonly exec: (sql: string) => void;
  readonly get: <T>(sql: string, params?: readonly SqlParams[]) => T | null;
  readonly all: <T>(sql: string, params?: readonly SqlParams[]) => readonly T[];
}

export interface CountSqlRow {
  readonly cnt: number;
}

export interface CorrIdSqlRow {
  readonly id: string;
  readonly corr_id: string;
}

export type IdSqlRow = { readonly id: string };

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

export interface RuntimeMetaSqlRow {
  readonly id: number;
  readonly instance_id: string;
  readonly write_seq: number;
  readonly active_bundle_sha: string | null;
  readonly instance_config_json: string;
  readonly mirror_epoch: number;
  readonly mirror_gen: number;
  readonly heartbeat_ts: number;
}

export interface BundleSqlRow {
  readonly bundle_sha256: string;
  readonly registry_json: string;
  readonly contracts_dts: string;
  readonly artifacts_zst: Uint8Array;
  readonly created_at: number;
}

export interface SignalIdTargetSqlRow {
  readonly id: string;
  readonly target: string;
  readonly schema_ver: number;
  readonly payload_ref: string;
}

export interface StaleSignalSqlRow {
  readonly id: string;
  readonly target: string;
  readonly schema_ver: number;
}

export interface TransitionGroupSqlRow {
  readonly target: string;
  readonly from_status: string | null;
  readonly to_status: string | null;
  readonly cnt: number;
}

export interface TargetCountSqlRow {
  readonly target: string;
  readonly cnt: number;
}
