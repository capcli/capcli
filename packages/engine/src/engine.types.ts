import type {
  BlobRow,
  CapcliDomainError,
  CellMessageManifest,
  CellMode,
  ClockFn,
  Culprit,
  DiagnosticCode,
  EntityVisibility,
  JcsObject,
  MirrorConfig,
  MirrorLease,
  RegistryJson,
  ResolvedViewSpec,
  RuntimeEnv,
  SchemaNode,
  SecretLeakConfidence,
  Taint,
  TransitionPair,
  TurnInputEnvelope,
  TurnViewData,
  VaultRef,
  VaultScanResponse,
  ViewEnvelope,
  ViewFenceSpec,
  ViewQueryInput,
  WorkerSandboxMode,
} from "@capcli/protocol";
import type { OperatorHttpRequest, PinnedHttpRequest, PinnedHttpResponse } from "@capcli/runtime";
import type { CellRow, IoOutboxInsert, JournalInsert, PermitRow, SignalInsert, SignalRow } from "./store-rows.types.js";

export interface BootPragmaSnapshot {
  readonly journal_mode: string;
  readonly synchronous: number;
  readonly user_version: number;
}

export interface ScopedBlobRecord {
  readonly blob: BlobRow;
  readonly scopes: readonly string[];
}

export interface ClaimedPrefetchRequest {
  readonly slot: string;
  readonly def: ResolvedViewSpec;
  readonly params: JcsObject;
}

export interface AdmissionRows {
  readonly permit: PermitRow | null;
  readonly live_epoch: number;
  readonly corr_turn_count: number;
  readonly queue_full: boolean;
  readonly registry_json: string | null;
}

interface ModuleTargetFields {
  readonly target_module?: string | undefined;
  readonly target_visibility?: EntityVisibility | undefined;
  readonly caller_module?: string | undefined;
}

export interface AdmissionContext extends ModuleTargetFields {
  readonly instance_env: RuntimeEnv;
  readonly resolved_target: string;
  readonly cell_type: string;
  readonly partition_key: string;
  readonly live_epoch: number;
  readonly fence_cols: readonly string[];
  readonly target_key: string;
  readonly permit_scope_key: string;
  readonly permit_rights: readonly string[];
  readonly permit_missing?: boolean | undefined;
  readonly permit_revoked?: boolean | undefined;
  readonly permit_budget?: number | undefined;
  readonly required_right: string;
  readonly root_id: string;
  readonly corr_turn_count: number;
  readonly turn_budget_ceiling: number | null;
  readonly queue_full: boolean;
  readonly vault_refs: readonly VaultRef[];
}

export interface TurnRows {
  readonly cell: CellRow | null;
  readonly live_epoch?: number | undefined;
  readonly permit: PermitRow | null;
  readonly root_permit: PermitRow | null;
  readonly corr_turn_count: number;
  readonly registry_json: string | null;
  readonly caller_module?: string | undefined;
}

export interface ClaimedTurnContext {
  readonly cell_type: string;
  readonly cell_mode: CellMode;
  readonly partition_key: string;
  readonly quarantined?: boolean | undefined;
  readonly cell_taint: Taint;
  readonly last_ts: number;
  readonly pre_state_json: string | null;
  readonly pre_state_status: string | null;
  readonly allowed_transitions: readonly TransitionPair[];
  readonly cell_module?: string | undefined;
  readonly cell_visibility?: EntityVisibility | undefined;
  readonly permit_scope_key: string;
  readonly permit_rights: readonly string[];
  readonly permit_revoked: boolean;
  readonly permit_paused_until: number | null;
  readonly permit_budget: number;
  readonly permit_expires_at: number | null;
  readonly root_revoked: boolean;
  readonly root_budget: number;
  readonly corr_turn_count: number;
  readonly turn_budget_ceiling: number | null;
  readonly max_attempts: number;
  readonly wire_bytes_ceiling: number;
  readonly fence_spec: ViewFenceSpec | null;
  readonly live_epoch: number;
  readonly expected_epoch?: number | undefined;
  readonly state_schema: SchemaNode | null;
  readonly input_schema: SchemaNode | null;
  readonly outbound_schemas: Readonly<Record<string, SchemaNode>>;
  readonly io_request_schemas: Readonly<Record<string, SchemaNode>>;
  readonly required_rights: readonly string[];
  readonly require_clean: boolean;
  readonly inbound_require_right?: string | undefined;
  readonly signal_taint: Taint;
  readonly signal_scope_key: string;
  readonly prefetch_defs: readonly ClaimedPrefetchRequest[];
  readonly topic_subscribers: Readonly<Record<string, readonly string[]>>;
  readonly partitioned_by_cell: Readonly<Record<string, string>>;
  readonly cell_schema_vers: Readonly<Record<string, number>>;
  readonly vault_refs: readonly VaultRef[];
  readonly caller_module?: string | undefined;
}

type TurnCellWriteMode = "set" | "delete";

export interface TurnCellWritePlan {
  readonly cell_type: string;
  readonly scope_key: string;
  readonly partition_key: string;
  readonly mode: TurnCellWriteMode;
  readonly next_json_state: string | null;
  readonly next_taint: Taint;
  readonly next_epoch: number;
  readonly schema_ver: number;
  readonly last_ts: number;
}

type TurnTerminalStatus = "committed" | "dlq";
type CancelMatchKind = "cancel_key" | "corr_id";

interface CancelMatchFact {
  readonly match_kind: CancelMatchKind;
  readonly match_value: string;
}

export interface TurnCommitPlan {
  readonly post_state_json: string | null;
  readonly signal_id: string;
  readonly terminal_status: TurnTerminalStatus;
  readonly cancel_target_prefix: string;
  readonly cell_write: TurnCellWritePlan | null;
  readonly cancel_matches: readonly CancelMatchFact[];
  readonly child_signals: readonly SignalInsert[];
  readonly io_outbox_items: readonly IoOutboxInsert[];
  readonly journal_row: JournalInsert;
}

type TurnFaultSignalStatus = "queued" | "dlq" | "cancelled_revoked" | "expired";

interface QuarantineCellFact {
  readonly cell_type: string;
  readonly scope_key: string;
  readonly partition_key: string;
}

export interface TurnFaultPlan {
  readonly signal_id: string;
  readonly next_signal_status: TurnFaultSignalStatus;
  readonly next_deliver_at: number;
  readonly quarantine_cell: QuarantineCellFact | null;
  readonly revoke_permit_id: string | null;
  readonly refund_budget_permit_ids: readonly string[];
  readonly pause_engine_dispatch: boolean;
  readonly journal_row: JournalInsert;
}

export type PendingCellUpcastRow = Pick<CellRow, "cell_type" | "scope_key" | "partition_key" | "state_epoch" | "schema_ver" | "json_state">;

export interface PendingSignalUpcastRow {
  readonly signal_id: string;
  readonly target: string;
  readonly schema_ver: number;
  readonly payload_ref: string;
}

export interface PreTurnPolicyInput extends ModuleTargetFields {
  readonly permit_revoked: boolean;
  readonly root_revoked: boolean;
  readonly permit_expires_at: number | null;
  readonly permit_paused_until: number | null;
  readonly permit_budget: number;
  readonly root_budget: number;
  readonly continuation: boolean;
  readonly permit_scope_key: string;
  readonly scope_key: string;
  readonly required_right?: string | undefined;
  readonly permit_rights: readonly string[];
  readonly taint: Taint;
  readonly require_clean: boolean;
  readonly target: string;
  readonly cell_quarantined?: boolean | undefined;
  readonly expected_epoch?: number | undefined;
  readonly live_epoch: number;
  readonly fence_view_id?: string | undefined;
  readonly fence_match?: boolean | undefined;
  readonly nowMs: number;
}

export interface PreTurnDenial {
  readonly code: DiagnosticCode;
  readonly error: CapcliDomainError;
}

export type PreTurnPolicyStage = "permit" | "fence" | "all";

export interface S3GetObjectResult {
  readonly bytes: Uint8Array;
  readonly etag: string | null;
}

export type IoSettleStatus = "done" | "failed" | "ambiguous";

export interface FaultInfo {
  readonly code: DiagnosticCode;
  readonly culprit: Culprit;
  readonly reason: string;
  readonly domain_error: CapcliDomainError | null;
  readonly leak_confidence: SecretLeakConfidence | null;
  readonly leak_kind: string | null;
}

export interface S3Credentials {
  readonly access_key_id: string;
  readonly secret_access_key: string;
  readonly session_token?: string | undefined;
  readonly region: string;
  readonly endpoint?: string | undefined;
}

type S3TransportRequest = Omit<OperatorHttpRequest, "headers" | "body" | "timeout_ms" | "overflow_message"> &
  Pick<PinnedHttpRequest, "headers" | "body" | "https_only" | "timeout_ms">;

export type S3TransportFn = (req: S3TransportRequest) => Promise<PinnedHttpResponse>;

export interface S3Deps {
  readonly credentials: S3Credentials;
  readonly now_ms: ClockFn;
  readonly transport?: S3TransportFn | undefined;
}

export interface MirrorTarget {
  readonly config: MirrorConfig;
  readonly s3: S3Deps;
}

export interface MirrorBinding extends MirrorTarget {
  readonly lease: MirrorLease;
  readonly on_lease?: ((lease: MirrorLease) => void) | undefined;
}

export type WorkerMode = "turn" | "upcast";

export interface WorkerRunOptions {
  readonly sandbox?: WorkerSandboxMode | undefined;
  readonly env?: RuntimeEnv | undefined;
}

export interface ApprovalGateCandidateFact {
  readonly target: string;
  readonly payload: JcsObject;
  readonly expected_epoch: number;
  readonly scope_key: string;
  readonly require_right: string;
  readonly message_name: string;
  readonly message_spec: CellMessageManifest;
  readonly transitions: readonly TransitionPair[];
  readonly state_status: string | null;
}

export type VaultScanFn = (text: string) => Promise<VaultScanResponse>;

export type SqlViewQueryInput = ViewQueryInput & {
  readonly def: ResolvedViewSpec;
};

export type SqlViewQueryFn = (input: SqlViewQueryInput) => Promise<ViewEnvelope>;

export type EngineExecDeps =
  | {
      readonly mode: "isolated";
      readonly mirror: MirrorBinding | null;
      readonly vault_scan: VaultScanFn;
      readonly sql_view_query: SqlViewQueryFn;
      readonly require_vault_scan: boolean;
    }
  | {
      readonly mode: "embedded";
      readonly mirror: MirrorBinding | null;
      readonly vault_scan: VaultScanFn | null;
      readonly sql_view_query: SqlViewQueryFn;
      readonly require_vault_scan: boolean;
    }
  | {
      readonly mode: "governance_snapshot";
      readonly mirror: null;
      readonly vault_scan: VaultScanFn | null;
      readonly sql_view_query: SqlViewQueryFn | null;
      readonly require_vault_scan: boolean;
    };

export interface DedupSignalInput {
  readonly scope_key: string;
  readonly resolved_target: string;
  readonly audit_payload_json: string;
  readonly idempotency_key: string;
  readonly dedup_global?: boolean | undefined;
}

export interface AdmittedSignalInput
  extends DedupSignalInput,
    Pick<SignalRow, "permit_id" | "root_id" | "corr_id" | "priority" | "schema_ver" | "precondition_json" | "taint" | "audit_meta_json"> {
  readonly signal_id: string;
}

export interface PreparedTurnContext {
  readonly turn_ctx: ClaimedTurnContext;
  readonly turn_input: TurnInputEnvelope;
  readonly prefetched: Readonly<Record<string, TurnViewData>>;
  readonly registry: RegistryJson | null;
}

export interface EngineStore {
  readonly db_path: string;
  readonly close: () => void;
}

export type OpenEngineStoreOptions =
  | { readonly kind: "bootstrap"; readonly must_exist?: boolean | undefined }
  | {
      readonly kind: "existing" | "readonly";
      readonly requested_env?: RuntimeEnv | undefined;
      readonly workspace_dir?: string | undefined;
      readonly state_dir?: string | undefined;
      readonly allow_drift?: boolean | undefined;
    };

export interface TransitionCountRecord {
  readonly message: string;
  readonly from_status: string | null;
  readonly to_status: string;
  readonly count: number;
}

export interface EngineScopedCounts {
  readonly quarantined_cells: number;
  readonly dlq_depth: number;
  readonly ambiguous_io: number;
  readonly status_cells: number;
}
