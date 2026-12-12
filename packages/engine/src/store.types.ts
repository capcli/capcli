import type { CellStatus, Principal, SignalRecord, SignalStatus, Taint, TransitionPair, ViewFenceSpec } from "@capcli/protocol";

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

export type IoOutboxStatus = "pending" | "in_flight" | "done" | "ambiguous" | "failed";

export interface SignalRow extends Omit<SignalRecord, "precondition"> {
  readonly precondition_json: string | null;
  readonly attempts: number;
  readonly leased_until: number | null;
  readonly status: SignalStatus;
  readonly audit_meta_json: string | null;
}

export interface DedupKeyRow {
  readonly cell_type: string;
  readonly scope_key: string;
  readonly partition_key: string;
  readonly idempotency_key: string;
  readonly signal_id: string;
  readonly expires_at: number;
}

export interface IoOutboxRow {
  readonly id: string;
  readonly signal_id: string;
  readonly resource_id: string;
  readonly op: string;
  readonly scope_key: string;
  readonly req_json: string;
  readonly reply_to: string;
  readonly idempotency_key: string;
  readonly deliver_at: number;
  readonly attempts: number;
  readonly status: IoOutboxStatus;
}

export interface BlobRow {
  readonly sha256: string;
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly created_at: number;
}

export interface BlobRefRow {
  readonly sha256: string;
  readonly scope_key: string;
  readonly ref_kind: string;
  readonly ref_id: string;
}

export interface BundleRow {
  readonly bundle_sha256: string;
  readonly registry_json: string;
  readonly contracts_dts: string;
  readonly artifacts_zst: Uint8Array;
  readonly created_at: number;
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

export type JournalOutcome = "committed" | "denied" | "cell_fault" | "engine_fault" | "cancelled" | "dlq" | "expired" | "ambiguous";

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

export interface RuntimeMetaRow {
  readonly id: 1;
  readonly instance_id: string;
  readonly write_seq: number;
  readonly active_bundle_sha: string | null;
  readonly instance_config_json: string;
  readonly mirror_epoch: number;
  readonly mirror_gen: number;
  readonly heartbeat_ts: number;
}

export interface EngineStoreHandle {
  readonly dbPath: string;
  readonly close: () => void;
}

export interface AdmissionContext {
  readonly liveEpoch: number;
  readonly fenceCols: readonly string[];
  readonly targetKey: string;
}

export interface ClaimedTurnContext {
  readonly permitBudget: number;
  readonly fence: ViewFenceSpec | null;
  readonly actualSyncSha256: string;
  readonly liveEpoch: number;
  readonly expectedEpoch?: number | undefined;
  readonly preStateStatus: string | null;
  readonly allowedTransitions: readonly TransitionPair[];
  readonly vaultLiterals: readonly string[];
}

export interface S3GetObjectResult {
  readonly bytes: Uint8Array;
  readonly etag: string | null;
}
