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
  readonly blobsDeleted: number;
  readonly archivedJournalRows: number;
}

export interface SnapshotBackupResult {
  readonly snapshot_id: string;
  readonly filePath: string;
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
  readonly refKind: string;
  readonly refId: string;
}

export interface SimulateTurnInput {
  readonly target: string;
  readonly payload: JcsValue;
  readonly permitId: string;
  readonly scope_key: string;
  readonly taint: Taint;
  readonly preStateOverride?: JcsValue | null | undefined;
  readonly preStateSource?: "fixture" | "override" | undefined;
  readonly prefetchedOverride?: Readonly<Record<string, TurnViewData>> | undefined;
  readonly sourceSchemaVer?: number | undefined;
  readonly expectedEpoch?: number | undefined;
  readonly viewFence?: ViewFenceSpec | undefined;
  readonly tsOverride?: number | undefined;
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
  readonly queuedSignalsByCell: Readonly<Record<string, number>>;
  readonly pendingIoByCell: Readonly<Record<string, number>>;
}

export interface CellStateUpgrade {
  readonly cell_type: string;
  readonly scope_key: string;
  readonly partitionKey: string;
  readonly expectedEpoch: number;
  readonly toSchemaVer: number;
  readonly nextJsonState: string;
}

export interface SignalPayloadUpgrade {
  readonly signal_id: string;
  readonly toSchemaVer: number;
  readonly nextPayloadRef: string;
}

export interface FullCutoverCommitInput {
  readonly bundle: AppliedBundleInput;
  readonly expectedBaseSha: string | null;
  readonly cellUpgrades: readonly CellStateUpgrade[];
  readonly signalUpgrades: readonly SignalPayloadUpgrade[];
  readonly cellIndexes: Readonly<Record<string, readonly (string | readonly string[])[]>>;
  readonly cellSchemaVers: Readonly<Record<string, number>>;
  readonly maxIndexes: number;
  readonly approvePendingId?: string | undefined;
  readonly nowMs: number;
}
