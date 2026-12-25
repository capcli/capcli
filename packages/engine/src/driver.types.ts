import type {
  BlobRow,
  CapcliDomainError,
  CellMessageManifest,
  CellMode,
  ClockFn,
  Culprit,
  DiagnosticCode,
  JcsObject,
  MirrorConfig,
  MirrorLease,
  RuntimeEnv,
  SchemaNode,
  Taint,
  TransitionPair,
  VaultBackend,
  VaultRef,
  ViewFenceSpec,
  WorkerSandboxMode,
} from "@capcli/protocol";
import type { PinnedHttpRequest, PinnedHttpResponse } from "@capcli/runtime";
import type { ResolvedViewEntry } from "./registry.types.js";
import type { CellRow, IoOutboxInsert, IoOutboxRow, JournalInsert, PermitRow, SignalInsert } from "./store.types.js";

export type {
  EngineRegistry,
  EngineRegistryCell,
  EngineRegistryResource,
  EngineRegistryView,
  ResolvedViewEntry,
} from "./registry.types.js";

export interface BootPragmaSnapshot {
  readonly journalMode: string;
  readonly synchronous: number;
  readonly userVersion: number;
}

export interface ScopedBlobRecord {
  readonly blob: BlobRow;
  readonly scopes: readonly string[];
}

export interface IoOutboxQuotaRecord {
  readonly row: IoOutboxRow;
  readonly permitId: string;
  readonly minCount: number;
  readonly monthCount: number;
}

export interface ReadonlyViewRows {
  readonly items: readonly JcsObject[];
  readonly readEpoch: number;
  readonly staleSnapshot: boolean;
}

export interface ClaimedPrefetchRequest {
  readonly slot: string;
  readonly def: ResolvedViewEntry;
  readonly params: JcsObject;
}

export interface RawAdmissionRows {
  readonly permit: PermitRow | null;
  readonly liveEpoch: number;
  readonly corrTurnCount: number;
  readonly queueFull: boolean;
  readonly registryJson: string | null;
}

export interface AdmissionContext {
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
  readonly permit: PermitRow | null;
  readonly rootPermit: PermitRow | null;
  readonly corrTurnCount: number;
  readonly registryJson: string | null;
}

export interface ClaimedTurnContext {
  readonly cellType: string;
  readonly cellMode: CellMode;
  readonly partitionKey: string;
  readonly requiredRights: readonly string[];
  readonly requireClean: boolean;
  readonly inboundRequireRight?: string | undefined;
  readonly cellQuarantined?: boolean | undefined;
  readonly cellTaint: Taint;
  readonly cellLastTs: number;
  readonly preStateJson: string | null;
  readonly stateSchema: SchemaNode | null;
  readonly inputSchema: SchemaNode | null;
  readonly outboundSchemas: Readonly<Record<string, SchemaNode>>;
  readonly ioRequestSchemas: Readonly<Record<string, SchemaNode>>;
  readonly signalTaint: Taint;
  readonly signalScopeKey: string;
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
  readonly fence: ViewFenceSpec | null;
  readonly liveEpoch: number;
  readonly expectedEpoch?: number | undefined;
  readonly preStateStatus: string | null;
  readonly allowedTransitions: readonly TransitionPair[];
  readonly prefetchDefs: readonly ClaimedPrefetchRequest[];
  readonly topicSubscribers: Readonly<Record<string, readonly string[]>>;
  readonly partitionedByCell: Readonly<Record<string, string>>;
  readonly cellSchemaVers: Readonly<Record<string, number>>;
  readonly vaultRefs: readonly VaultRef[];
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

export interface PreTurnPolicyInput {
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

export interface HttpTransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface S3GetObjectResult {
  readonly bytes: Uint8Array;
  readonly etag: string | null;
}

export type EgressFetchRequest = Omit<PinnedHttpRequest, "body"> & {
  readonly body?: string | undefined;
  readonly maxRedirects?: number | undefined;
};

export type IoSettleStatus = "done" | "failed" | "ambiguous";

export interface FaultInfo {
  readonly code: DiagnosticCode;
  readonly culprit: Culprit;
  readonly reason: string;
  readonly domainError: CapcliDomainError | null;
}

/** Caller-supplied S3 credentials; engine never reads AWS env vars itself. */
export interface S3Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string | undefined;
  readonly region: string;
  readonly endpoint?: string | undefined;
}

export type S3TransportRequest = Omit<PinnedHttpRequest, "egressHosts">;

export type S3TransportResponse = PinnedHttpResponse;

export type S3TransportFn = (req: S3TransportRequest) => Promise<S3TransportResponse>;

/** Explicit S3 dependencies: credentials and clock injected; transport defaults to runtime pinned HTTP. */
export interface S3Deps {
  readonly credentials: S3Credentials;
  readonly nowMs: ClockFn;
  readonly transport?: S3TransportFn | undefined;
}

/** Mirror target without a lease (restore push); binding adds the lease. */
export interface MirrorTarget {
  readonly config: MirrorConfig;
  readonly s3: S3Deps;
}

/** Mirror binding threaded through dispatch/io/permit: config + lease + explicit S3 deps. */
export interface MirrorBinding extends MirrorTarget {
  readonly lease: MirrorLease;
}

export type RedirectState = Pick<PinnedHttpRequest, "url" | "method"> & {
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
};

export interface VaultOptions {
  readonly backend?: VaultBackend | undefined;
}

export type VaultSecretSource = "env" | "vault_file";

export interface ResolvedVaultSecrets {
  readonly values: Readonly<Record<string, string>>;
  readonly sources: Readonly<Record<string, VaultSecretSource>>;
}

export type WorkerMode = "turn" | "upcast";

export interface WorkerRunOptions {
  readonly sandbox?: WorkerSandboxMode | undefined;
  readonly env?: RuntimeEnv | undefined;
}

/**
 * One approval-gate candidate fact per (cell, message). Engine returns facts;
 * surface ranks them with protocol rankApprovalGateMessage and picks.
 */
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
