import type {
  BlobRefInput,
  BlobRow,
  CapcliDomainError,
  CellMessageManifest,
  CellMode,
  CellStatus,
  ClockFn,
  Culprit,
  DiagnosticCode,
  EntityVisibility,
  InspectTurnResult,
  IoOutboxRowLike,
  IoOutboxStatus,
  JcsObject,
  JournalOutcome,
  MirrorConfig,
  MirrorLease,
  PermitSummary,
  RegistryJson,
  ResolvedViewSpec,
  RuntimeEnv,
  RuntimeMetaRow,
  SchemaNode,
  ServerConfig,
  ServerHealth,
  ServerStatus,
  SignalRecord,
  SignalStatus,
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

export interface BootPragmaSnapshot {
  readonly journalMode: string;
  readonly synchronous: number;
  readonly userVersion: number;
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
  readonly liveEpoch: number;
  readonly corrTurnCount: number;
  readonly queueFull: boolean;
  readonly registryJson: string | null;
}

interface ModuleTargetFields {
  readonly target_module?: string | undefined;
  readonly target_visibility?: EntityVisibility | undefined;
  readonly caller_module?: string | undefined;
}

export interface AdmissionContext extends ModuleTargetFields {
  readonly instanceEnv: RuntimeEnv;
  readonly resolvedTarget: string;
  readonly cellType: string;
  readonly partitionKey: string;
  readonly liveEpoch: number;
  readonly fenceCols: readonly string[];
  readonly targetKey: string;
  readonly permitScopeKey: string;
  readonly permitRights: readonly string[];
  readonly permitMissing?: boolean | undefined;
  readonly permitRevoked?: boolean | undefined;
  readonly permitBudget?: number | undefined;
  readonly requiredRight: string;
  readonly rootId: string;
  readonly corrTurnCount: number;
  readonly turnBudgetCeiling: number | null;
  readonly queueFull: boolean;
  readonly vaultRefs: readonly VaultRef[];
}

export interface TurnRows {
  readonly cell: CellRow | null;
  readonly liveEpoch?: number | undefined;
  readonly permit: PermitRow | null;
  readonly rootPermit: PermitRow | null;
  readonly corrTurnCount: number;
  readonly registryJson: string | null;
  readonly caller_module?: string | undefined;
}

export interface ClaimedTurnContext {
  readonly cellType: string;
  readonly cellMode: CellMode;
  readonly partitionKey: string;
  readonly quarantined?: boolean | undefined;
  readonly cellTaint: Taint;
  readonly lastTs: number;
  readonly preStateJson: string | null;
  readonly preStateStatus: string | null;
  readonly allowedTransitions: readonly TransitionPair[];
  readonly cellModule?: string | undefined;
  readonly cellVisibility?: EntityVisibility | undefined;
  readonly permitScopeKey: string;
  readonly permitRights: readonly string[];
  readonly permitRevoked: boolean;
  readonly permitPausedUntil: number | null;
  readonly permitBudget: number;
  readonly permitExpiresAt: number | null;
  readonly rootRevoked: boolean;
  readonly rootBudget: number;
  readonly corrTurnCount: number;
  readonly turnBudgetCeiling: number | null;
  readonly maxAttempts: number;
  readonly wireBytesCeiling: number;
  readonly fenceSpec: ViewFenceSpec | null;
  readonly liveEpoch: number;
  readonly expectedEpoch?: number | undefined;
  readonly stateSchema: SchemaNode | null;
  readonly inputSchema: SchemaNode | null;
  readonly outboundSchemas: Readonly<Record<string, SchemaNode>>;
  readonly ioRequestSchemas: Readonly<Record<string, SchemaNode>>;
  readonly requiredRights: readonly string[];
  readonly requireClean: boolean;
  readonly inboundRequireRight?: string | undefined;
  readonly signalTaint: Taint;
  readonly signalScopeKey: string;
  readonly prefetchDefs: readonly ClaimedPrefetchRequest[];
  readonly topicSubscribers: Readonly<Record<string, readonly string[]>>;
  readonly partitionedByCell: Readonly<Record<string, string>>;
  readonly cellSchemaVers: Readonly<Record<string, number>>;
  readonly vaultRefs: readonly VaultRef[];
  readonly caller_module?: string | undefined;
}

type TurnCellWriteMode = "set" | "delete";

export interface TurnCellWritePlan {
  readonly cellType: string;
  readonly scopeKey: string;
  readonly partitionKey: string;
  readonly mode: TurnCellWriteMode;
  readonly nextJsonState: string | null;
  readonly nextTaint: Taint;
  readonly nextEpoch: number;
  readonly schemaVer: number;
  readonly lastTs: number;
}

type TurnTerminalStatus = "committed" | "dlq";
type CancelMatchKind = "cancel_key" | "corr_id";

interface CancelMatchFact {
  readonly matchKind: CancelMatchKind;
  readonly matchValue: string;
}

export interface TurnCommitPlan {
  readonly postStateJson: string | null;
  readonly signalId: string;
  readonly terminalStatus: TurnTerminalStatus;
  readonly cancelTargetPrefix: string;
  readonly cellWrite: TurnCellWritePlan | null;
  readonly cancelMatches: readonly CancelMatchFact[];
  readonly childSignals: readonly SignalInsert[];
  readonly ioOutboxItems: readonly IoOutboxInsert[];
  readonly journalRow: JournalInsert;
}

type TurnFaultSignalStatus = "queued" | "dlq" | "cancelled_revoked" | "expired";

interface QuarantineCellFact {
  readonly cellType: string;
  readonly scopeKey: string;
  readonly partitionKey: string;
}

export interface TurnFaultPlan {
  readonly signalId: string;
  readonly nextSignalStatus: TurnFaultSignalStatus;
  readonly nextDeliverAt: number;
  readonly quarantineCell: QuarantineCellFact | null;
  readonly revokePermitId: string | null;
  readonly refundBudgetPermitIds: readonly string[];
  readonly pauseEngineDispatch: boolean;
  readonly journalRow: JournalInsert;
}

export interface PendingCellUpcastRow {
  readonly cellType: string;
  readonly scopeKey: string;
  readonly partitionKey: string;
  readonly stateEpoch: number;
  readonly schemaVer: number;
  readonly jsonState: string;
}

export interface PendingSignalUpcastRow {
  readonly signalId: string;
  readonly target: string;
  readonly schemaVer: number;
  readonly payloadRef: string;
}

export interface PreTurnPolicyInput extends ModuleTargetFields {
  readonly permitRevoked: boolean;
  readonly rootRevoked: boolean;
  readonly permitExpiresAt: number | null;
  readonly permitPausedUntil: number | null;
  readonly permitBudget: number;
  readonly rootBudget: number;
  readonly continuation: boolean;
  readonly permitScopeKey: string;
  readonly scopeKey: string;
  readonly requiredRight?: string | undefined;
  readonly permitRights: readonly string[];
  readonly taint: Taint;
  readonly requireClean: boolean;
  readonly target: string;
  readonly cellQuarantined?: boolean | undefined;
  readonly expectedEpoch?: number | undefined;
  readonly liveEpoch: number;
  readonly fenceViewId?: string | undefined;
  readonly fenceMatch?: boolean | undefined;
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
  readonly domainError: CapcliDomainError | null;
}

export interface S3Credentials {
  readonly access_key_id: string;
  readonly secret_access_key: string;
  readonly session_token?: string | undefined;
  readonly region: string;
  readonly endpoint?: string | undefined;
}

type S3TransportRequest = Omit<OperatorHttpRequest, "headers" | "body" | "timeoutMs" | "overflowMessage"> &
  Pick<PinnedHttpRequest, "headers" | "body" | "https_only" | "timeoutMs">;

export type S3TransportFn = (req: S3TransportRequest) => Promise<PinnedHttpResponse>;

export interface S3Deps {
  readonly credentials: S3Credentials;
  readonly nowMs: ClockFn;
  readonly transport?: S3TransportFn | undefined;
}

export interface MirrorTarget {
  readonly config: MirrorConfig;
  readonly s3: S3Deps;
}

export interface MirrorBinding extends MirrorTarget {
  readonly lease: MirrorLease;
  readonly onLease?: ((lease: MirrorLease) => void) | undefined;
}

export type WorkerMode = "turn" | "upcast";

export interface WorkerRunOptions {
  readonly sandbox?: WorkerSandboxMode | undefined;
  readonly env?: RuntimeEnv | undefined;
}

export interface ApprovalGateCandidateFact {
  readonly target: string;
  readonly payload: JcsObject;
  readonly expectedEpoch: number;
  readonly scopeKey: string;
  readonly requireRight: string;
  readonly messageName: string;
  readonly messageSpec: CellMessageManifest;
  readonly transitions: readonly TransitionPair[];
  readonly stateStatus: string | null;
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
      readonly vaultScan: VaultScanFn;
      readonly sqlViewQuery: SqlViewQueryFn | null;
      readonly requireVaultScan: boolean;
    }
  | {
      readonly mode: "embedded";
      readonly mirror: MirrorBinding | null;
      readonly vaultScan: VaultScanFn | null;
      readonly sqlViewQuery: SqlViewQueryFn;
      readonly requireVaultScan: boolean;
    }
  | {
      readonly mode: "governance_snapshot";
      readonly mirror: null;
      readonly vaultScan: VaultScanFn | null;
      readonly sqlViewQuery: SqlViewQueryFn | null;
      readonly requireVaultScan: boolean;
    };

export interface DedupSignalInput {
  readonly scopeKey: string;
  readonly resolvedTarget: string;
  readonly auditPayloadJson: string;
  readonly idempotencyKey: string;
  readonly dedupGlobal?: boolean | undefined;
}

export interface AdmittedSignalInput extends DedupSignalInput {
  readonly signalId: string;
  readonly permitId: string;
  readonly rootId: string;
  readonly corrId: string;
  readonly priority: SignalInsert["priority"];
  readonly schemaVer: number;
  readonly preconditionJson: string | null;
  readonly taint: Taint;
  readonly auditMetaJson: string | null;
}

export interface PreparedTurnContext {
  readonly turnCtx: ClaimedTurnContext;
  readonly turnInput: TurnInputEnvelope;
  readonly prefetched: Readonly<Record<string, TurnViewData>>;
  readonly registry: RegistryJson | null;
}

export interface EngineStore {
  readonly dbPath: string;
  readonly close: () => void;
}

export type OpenEngineStoreOptions =
  | { readonly kind: "bootstrap"; readonly mustExist?: boolean | undefined }
  | {
      readonly kind: "existing" | "readonly";
      readonly requestedEnv?: RuntimeEnv | undefined;
      readonly workspaceDir?: string | undefined;
      readonly stateDir?: string | undefined;
      readonly allowDrift?: boolean | undefined;
    };

export interface CorrSignalRecord {
  readonly signalId: string;
  readonly target: string;
  readonly status: string;
  readonly attempts: number;
  readonly deliverAt: number;
  readonly leasedUntil: number | null;
}

export interface TransitionCountRecord {
  readonly message: string;
  readonly fromStatus: string | null;
  readonly toStatus: string;
  readonly count: number;
}

export interface CellCountRecord {
  readonly cellType: string;
  readonly rows: number;
  readonly statusCounts: Readonly<Record<string, number>>;
  readonly quarantined: number;
  readonly dlq: number;
}

export interface EngineMetricsSnapshot {
  readonly quarantinedCells: number;
  readonly dlqDepth: number;
  readonly ambiguousIo: number;
  readonly secretLeaks: number;
  readonly walBytes: number;
  readonly freeDiskPct: number;
}

export interface EngineScopedCounts {
  readonly quarantinedCells: number;
  readonly dlqDepth: number;
  readonly ambiguousIo: number;
  readonly statusCells: number;
}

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
  readonly registeredAtMs: number | null;
  readonly restartAttempts: number;
  readonly views: readonly string[];
  readonly lastExitCode: number | null;
  readonly lastCrashAt: number | null;
}

export interface SchemaStateCore {
  readonly userVersion: number;
  readonly tableCount: number;
  readonly schemaSql: readonly string[];
}

type SqlRowOf<T> = {
  readonly [K in keyof T]-?: T[K] extends string ? string : T[K] extends number ? number : Exclude<T[K], undefined>;
};

export type PermitSqlRow = SqlRowOf<PermitRow>;
export type CellSqlRow = SqlRowOf<CellRow>;
export type SignalSqlRow = SqlRowOf<SignalRow>;
export type JournalSqlRow = SqlRowOf<JournalRow>;
export type IoOutboxSqlRow = SqlRowOf<IoOutboxRow>;
export type RuntimeMetaSqlRow = SqlRowOf<RuntimeMetaRow>;

export type CorrIdSqlRow = Pick<SignalSqlRow, "id" | "corr_id">;
export type BlobScopeSqlRow = Pick<BlobRefRow, "scope_key">;
export type SignalIdTargetSqlRow = Pick<SignalSqlRow, "id" | "target" | "schema_ver" | "payload_ref">;
export type StaleSignalSqlRow = Pick<SignalSqlRow, "id" | "target" | "schema_ver">;

export interface TransitionGroupSqlRow {
  readonly target: string;
  readonly from_status: string | null;
  readonly to_status: string | null;
  readonly cnt: number;
}
