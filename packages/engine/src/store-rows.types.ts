import type {
  BlobRefInput,
  CellStatus,
  InspectTurnResult,
  IoOutboxRowLike,
  IoOutboxStatus,
  JournalOutcome,
  PermitSummary,
  RuntimeMetaRow,
  ServerConfig,
  ServerHealth,
  ServerStatus,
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
}

export interface SignalInsert extends Omit<SignalRow, "attempts" | "leased_until"> {
  readonly attempts?: number | undefined;
  readonly leased_until?: number | null | undefined;
}

export interface IoOutboxRow extends IoOutboxRowLike {
  readonly permit_id: string;
  readonly deliver_at: number;
  readonly leased_until: number | null;
  readonly http_status: number | null;
  readonly error_code: string | null;
  readonly created_at: number;
  readonly status: IoOutboxStatus;
}

export interface IoOutboxInsert extends Omit<IoOutboxRow, "attempts" | "status" | "leased_until" | "http_status" | "error_code"> {
  readonly status: IoOutboxStatus;
}

interface BlobRefRow extends BlobRefInput {
  readonly sha256: string;
}

export type PermitRow = Omit<PermitSummary, "rights"> & {
  readonly token_hash: string;
  readonly rights_json: string;
};

export interface JournalRow
  extends Pick<InspectTurnResult, "turn_id" | "signal_id" | "corr_id" | "target" | "cell_type" | "scope_key" | "permit_id"> {
  readonly seq: number;
  readonly partition_key: string;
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
  readonly commit_seq: number | null;
  readonly state_epoch: number;
  readonly schema_ver: number;
  readonly taint: Taint;
  readonly deleted_at: number | null;
  readonly post_state_zst: Uint8Array | null;
}

export type JournalInsert = Omit<
  JournalRow,
  "seq" | "commit_seq" | "state_epoch" | "schema_ver" | "taint" | "deleted_at" | "post_state_zst"
> & {
  readonly commit_seq?: number | null | undefined;
  readonly state_epoch?: number | undefined;
  readonly schema_ver?: number | undefined;
  readonly taint?: Taint | undefined;
  readonly deleted_at?: number | null | undefined;
  readonly post_state_zst?: Uint8Array | null | undefined;
};

export interface ServerEntry {
  readonly config: ServerConfig;
  readonly status: ServerStatus;
  readonly health: ServerHealth | null;
  readonly registered_at_ms: number | null;
  readonly restart_attempts: number;
  readonly views: readonly string[];
  readonly last_exit_code: number | null;
  readonly last_crash_at: number | null;
}

export interface SchemaStateCore {
  readonly user_version: number;
  readonly table_count: number;
  readonly schema_sql: readonly string[];
}

export type PermitSqlRow = Omit<PermitRow, "principal" | "taint"> & {
  readonly principal: string;
  readonly taint: string;
};

export type CellSqlRow = Omit<CellRow, "taint" | "status"> & {
  readonly taint: string;
  readonly status: string;
};

export type SignalSqlRow = Omit<SignalRow, "priority" | "taint" | "status"> & {
  readonly priority: string;
  readonly taint: string;
  readonly status: string;
};

export type JournalSqlRow = Omit<JournalRow, "outcome" | "taint"> & {
  readonly outcome: string;
  readonly taint: string;
};

export type IoOutboxSqlRow = Omit<IoOutboxRow, "status"> & {
  readonly status: string;
};

export type RuntimeMetaSqlRow = Omit<RuntimeMetaRow, "id"> & {
  readonly id: number;
  readonly cutover_locked: number;
  readonly mirror_fenced: number;
};

export type CorrIdSqlRow = Pick<SignalSqlRow, "id" | "corr_id">;
export type BlobScopeSqlRow = Pick<BlobRefRow, "scope_key">;
export type SignalIdTargetSqlRow = Pick<SignalSqlRow, "id" | "target" | "schema_ver" | "payload_ref">;
export type StaleSignalSqlRow = Pick<SignalSqlRow, "id" | "target" | "schema_ver">;
export type ReplySourceSqlRow = Pick<SignalSqlRow, "permit_id" | "root_id" | "corr_id" | "priority" | "schema_ver" | "taint">;

export interface TransitionGroupSqlRow {
  readonly target: string;
  readonly from_status: string | null;
  readonly to_status: string | null;
  readonly cnt: number;
}
