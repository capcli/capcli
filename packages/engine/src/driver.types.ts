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
import type { PinnedHttpRequest, PinnedHttpResponse } from "@capcli/runtime";
import type { CellRow, IoOutboxInsert, JournalInsert, PermitRow, SignalInsert } from "./store.types.js";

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

export interface RawAdmissionRows {
  readonly permit: PermitRow | null;
  readonly liveEpoch: number;
  readonly corrTurnCount: number;
  readonly queueFull: boolean;
  readonly registryJson: string | null;
}

interface ModuleTargetContext {
  readonly targetModule?: string | undefined;
  readonly targetVisibility?: EntityVisibility | undefined;
  readonly callerModule?: string | undefined;
}

export interface AdmissionContext extends ModuleTargetContext {
  readonly instanceEnv: RuntimeEnv;
  readonly resolvedTarget: string;
  readonly cellType: string;
  readonly partitionKey: string;
  readonly liveEpoch: number;
  readonly fenceCols: readonly string[];
  readonly targetKey: string;
  readonly permitScopeKey: string;
  readonly permitRights: readonly string[];
  readonly requiredRight: string;
  readonly rootId: string;
  readonly corrTurnCount: number;
  readonly turnBudgetCeiling: number | null;
  readonly queueFull: boolean;
  readonly vaultRefs: readonly VaultRef[];
}

export interface RawTurnRows {
  readonly cell: CellRow | null;
  readonly liveEpoch?: number | undefined;
  readonly permit: PermitRow | null;
  readonly rootPermit: PermitRow | null;
  readonly corrTurnCount: number;
  readonly registryJson: string | null;
  readonly callerModule?: string | undefined;
}

export interface ClaimedCellContext {
  readonly cellType: string;
  readonly cellMode: CellMode;
  readonly partitionKey: string;
  readonly quarantined?: boolean | undefined;
  readonly taint: Taint;
  readonly lastTs: number;
  readonly preStateJson: string | null;
  readonly preStateStatus: string | null;
  readonly allowedTransitions: readonly TransitionPair[];
  readonly module?: string | undefined;
  readonly visibility?: EntityVisibility | undefined;
}

export interface ClaimedPermitContext {
  readonly scopeKey: string;
  readonly rights: readonly string[];
  readonly revoked: boolean;
  readonly pausedUntil: number | null;
  readonly budget: number;
  readonly expiresAt: number | null;
}

export interface ClaimedRootContext {
  readonly revoked: boolean;
  readonly budget: number;
}

export interface ClaimedBudgetContext {
  readonly corrTurnCount: number;
  readonly turnBudgetCeiling: number | null;
  readonly maxAttempts: number;
  readonly wireBytesCeiling: number;
}

export interface ClaimedFenceContext {
  readonly spec: ViewFenceSpec | null;
  readonly liveEpoch: number;
  readonly expectedEpoch?: number | undefined;
}

export interface ClaimedSchemasContext {
  readonly state: SchemaNode | null;
  readonly input: SchemaNode | null;
  readonly outbound: Readonly<Record<string, SchemaNode>>;
  readonly ioRequest: Readonly<Record<string, SchemaNode>>;
}

export interface ClaimedRoutingContext {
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
  readonly callerModule?: string | undefined;
}

export interface ClaimedTurnContext {
  readonly cell: ClaimedCellContext;
  readonly permit: ClaimedPermitContext;
  readonly root: ClaimedRootContext;
  readonly budget: ClaimedBudgetContext;
  readonly fence: ClaimedFenceContext;
  readonly schemas: ClaimedSchemasContext;
  readonly routing: ClaimedRoutingContext;
}

export type TurnCellWriteMode = "set" | "delete";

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

export type TurnTerminalStatus = "committed" | "dlq";
type CancelMatchKind = "cancel_key" | "corr_id";

export interface CancelMatchFact {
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

export type TurnFaultSignalStatus = "queued" | "dlq" | "cancelled_revoked" | "expired";

export interface QuarantineCellFact {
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

export interface PreTurnPolicyInput extends ModuleTargetContext {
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
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string | undefined;
  readonly region: string;
  readonly endpoint?: string | undefined;
}

export type S3TransportRequest = Omit<PinnedHttpRequest, "egress_hosts">;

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
