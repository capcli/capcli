import type { DiagnosticCode, Effect, JcsValue, Taint, TurnViewData, ViewFenceSpec } from "./wire.types.js";

export interface MirrorHead {
  readonly epoch: number;
  readonly holder_id: string;
  readonly gen: number;
  readonly wal_bytes: number;
  readonly base_key: string;
  readonly heartbeat_ts: number;
}

export interface MirrorLease {
  readonly head: MirrorHead;
  readonly etag: string;
}

export interface MirrorConfig {
  readonly uri: string;
  readonly region?: string | undefined;
  readonly sync?: boolean | undefined;
}

export interface LifecycleSweepResult {
  readonly tombstones_deleted: number;
  readonly blobs_deleted: number;
  readonly archived_journal_rows: number;
}

export interface SnapshotBackupResult {
  readonly snapshot_id: string;
  readonly file_path: string;
}

export interface CellRepairResult {
  readonly cell_type: string;
  readonly scope_key: string;
  readonly partition_key: string;
  readonly status: "active";
  readonly dropped_poison: boolean;
}

export interface PrometheusSnapshot {
  readonly quarantined_cells: number;
  readonly dlq_depth: number;
  readonly ambiguous_io: number;
  readonly wal_bytes: number;
  readonly free_disk_pct: number;
  readonly secret_leaks: number;
}

export interface AppliedBundleInput {
  readonly bundle_sha256: string;
  readonly registry_json: string;
  readonly contracts_dts: string;
  readonly artifacts_zst: Uint8Array;
}

export interface BlobRefInput {
  readonly scope_key: string;
  readonly ref_kind: string;
  readonly ref_id: string;
}

export interface SimulateTurnInput {
  readonly target: string;
  readonly payload: JcsValue;
  readonly permit_id: string;
  readonly scope_key: string;
  readonly taint: Taint;
  readonly pre_state_override?: JcsValue | null | undefined;
  readonly pre_state_source?: "fixture" | "override" | undefined;
  readonly prefetched_override?: Readonly<Record<string, TurnViewData>> | undefined;
  readonly source_schema_ver?: number | undefined;
  readonly expected_epoch?: number | undefined;
  readonly view_fence?: ViewFenceSpec | undefined;
  readonly ts_override?: number | undefined;
}

export interface SimulateTurnResult {
  readonly pre_state: JcsValue | null;
  readonly pre_state_source: "live" | "fixture" | "override";
  readonly pre_status: string | null;
  readonly next_status: string | null;
  readonly effects: readonly Effect[];
  readonly logs: readonly string[];
  readonly would_deny: readonly DiagnosticCode[];
  readonly state_modified: false;
}

export interface LiveCellSummary {
  readonly cell_type: string;
  readonly rows: number;
  readonly status_counts: Readonly<Record<string, number>>;
  readonly quarantined: number;
  readonly dlq: number;
}

export interface AttentionSnapshot {
  readonly quarantined: number;
  readonly dlq: number;
  readonly ambiguous_io: number;
  readonly awaiting_approval: number;
}

export interface ObservedTransition {
  readonly msg: string;
  readonly from_status: string | null;
  readonly to_status: string;
  readonly count: number;
}

export type IoOutboxStatus = "pending" | "in_flight" | "done" | "ambiguous" | "failed";

export interface SafeRetireMetrics {
  readonly queued_signals_by_cell: Readonly<Record<string, number>>;
  readonly pending_io_by_cell: Readonly<Record<string, number>>;
}

export interface CellStateUpgrade {
  readonly cell_type: string;
  readonly scope_key: string;
  readonly partition_key: string;
  readonly expected_epoch: number;
  readonly to_schema_ver: number;
  readonly next_json_state: string;
}

export interface SignalPayloadUpgrade {
  readonly signal_id: string;
  readonly to_schema_ver: number;
  readonly next_payload_ref: string;
}

export interface FullCutoverCommitInput {
  readonly bundle: AppliedBundleInput;
  readonly expected_base_sha: string | null;
  readonly cell_upgrades: readonly CellStateUpgrade[];
  readonly signal_upgrades: readonly SignalPayloadUpgrade[];
  readonly cell_indexes: Readonly<Record<string, readonly (string | readonly string[])[]>>;
  readonly cell_schema_vers: Readonly<Record<string, number>>;
  readonly max_indexes: number;
  readonly approve_pending_id?: string | undefined;
  readonly now_ms: number;
}
