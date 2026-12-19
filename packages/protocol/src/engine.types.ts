import type { IoReply } from "./resource.types.js";
import type { SchemaNode } from "./schema.types.js";
import type {
  DiagnosticCode,
  Effect,
  JcsObject,
  JcsValue,
  JournalOutcome,
  SignalPrecondition,
  SignalPriority,
  Taint,
  TurnViewData,
  ViewFenceSpec,
} from "./wire.types.js";

export interface EngineStoreHandle {
  readonly dbPath: string;
  readonly close: () => void;
}

export interface BlobRow {
  readonly sha256: string;
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly created_at: number;
}

export interface BundleRow {
  readonly bundle_sha256: string;
  readonly registry_json: string;
  readonly contracts_dts: string;
  readonly artifacts_zst: Uint8Array;
  readonly created_at: number;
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

export interface ViewDefinition {
  readonly id: string;
  readonly sql: string;
  readonly keyCol: string;
  readonly keyCell?: string | undefined;
  readonly priorityCol?: string | undefined;
  readonly optionalParams: readonly string[];
  readonly fenceCols: readonly string[];
  readonly volatileCols: readonly string[];
}

export interface ViewQueryInput {
  readonly scopeKey: string;
  readonly params: JcsObject;
  readonly limit?: number | undefined;
  readonly afterKey?: string | undefined;
  readonly cutKey?: string | undefined;
}

export interface ViewPagination {
  readonly has_more: boolean;
  readonly next_cursor: string | null;
}

export interface ViewEnvelope {
  readonly items: readonly JcsObject[];
  readonly pagination: ViewPagination;
  readonly view_sha256: string;
  readonly result_sha256: string;
  readonly read_epoch: number;
  readonly stale_snapshot?: boolean | undefined;
}

export interface AdmissionEmitInput {
  readonly target: string;
  readonly payload: JcsValue;
  readonly schema: SchemaNode;
  readonly permitId: string;
  readonly signalId: string;
  readonly taint: Taint;
  readonly requireClean?: boolean | undefined;
  readonly scopeKey: string;
  readonly corrId?: string | undefined;
  readonly dedupKey?: string | undefined;
  readonly priority?: SignalPriority | undefined;
  readonly precondition?: SignalPrecondition | undefined;
  readonly auditMetaJson?: string | undefined;
}

export interface AdmissionEmitResult {
  readonly signal_id: string;
  readonly corr_id: string;
  readonly state_modified: boolean;
  readonly deduplicated: boolean;
}

export interface DispatchCycleResult {
  readonly claimed: number;
  readonly committed: number;
  readonly failed: number;
}

export interface IoExecutionResult {
  readonly status: "done" | "retry" | "ambiguous" | "failed";
  readonly http_status?: number | undefined;
  readonly error_code?: DiagnosticCode | undefined;
  readonly next_deliver_at?: number | undefined;
  readonly reply_payload?: IoReply | undefined;
}

export interface ReconcileIoInput {
  readonly ioId: string;
  readonly resolution: "ok" | "fail";
  readonly payload?: JcsValue | undefined;
}

export interface WebhookIngressInput {
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBody: string;
  readonly nowMs: number;
}

export interface WebhookIngressResult {
  readonly httpStatus: 202 | 400 | 401 | 413 | 429;
  readonly signalId?: string | undefined;
}

export interface WebhookServerHandle {
  readonly addr: string;
  readonly stop: () => Promise<void>;
}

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
  readonly tombstonesDeleted: number;
  readonly blobsDeleted: number;
  readonly archivedJournalRows: number;
}

export interface SnapshotBackupResult {
  readonly snapshotId: string;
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
  readonly scopeKey: string;
  readonly refKind: string;
  readonly refId: string;
}

export interface SimulateTurnInput {
  readonly target: string;
  readonly payload: JcsValue;
  readonly permitId: string;
  readonly scopeKey: string;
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

export interface JournalTurnsFilter {
  readonly cellType?: string | undefined;
  readonly permitId?: string | undefined;
  readonly scopeKey: string;
  readonly sinceTs?: number | undefined;
  readonly outcome?: JournalOutcome | undefined;
  readonly sessionId?: string | undefined;
  readonly limit: number;
}

export interface AttentionSnapshot {
  readonly quarantined: number;
  readonly dlq: number;
  readonly ambiguousIo: number;
  readonly awaitingApproval: number;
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
  readonly cellType: string;
  readonly scopeKey: string;
  readonly partitionKey: string;
  readonly expectedEpoch: number;
  readonly toSchemaVer: number;
  readonly nextJsonState: string;
}

export interface SignalPayloadUpgrade {
  readonly signalId: string;
  readonly toSchemaVer: number;
  readonly nextPayloadRef: string;
}

export interface FullCutoverCommitInput {
  readonly bundle: AppliedBundleInput;
  readonly expectedBaseSha: string | null;
  readonly cellUpgrades: readonly CellStateUpgrade[];
  readonly signalUpgrades: readonly SignalPayloadUpgrade[];
  readonly cellIndexes: Readonly<Record<string, readonly (string | readonly string[])[]>>;
  readonly approvePendingId?: string | undefined;
  readonly nowMs: number;
}
