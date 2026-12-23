import type {
  CapcliDomainError,
  CellConcurrency,
  CellMode,
  ClockFn,
  Culprit,
  DiagnosticCode,
  JcsObject,
  MessageSpecCore,
  PrefetchBindingSpec,
  ResourceOpSpec,
  RuntimeEnv,
  SchemaNode,
  SqlScalar,
  Taint,
  TransitionPair,
  VaultBackend,
  VaultRef,
  ViewDefinition,
  ViewFenceSpec,
} from "@capcli/protocol";
import type { CellRow, IoOutboxInsert, IoOutboxRow, JournalInsert, PermitRow, SignalInsert } from "./store.types.js";

export interface BootPragmaSnapshot {
  readonly journalMode: string;
  readonly synchronous: number;
  readonly userVersion: number;
}

export interface ScopedBlobRecord {
  readonly blob: {
    readonly sha256: string;
    readonly bytes: Uint8Array;
    readonly mime: string;
    readonly created_at: number;
  };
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
  readonly def: ViewDefinition;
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

export interface TurnCellWritePlan {
  readonly cellType: string;
  readonly scopeKey: string;
  readonly partitionKey: string;
  readonly mode: "set" | "delete";
  readonly nextJsonState: string | null;
  readonly nextTaint: Taint;
  readonly nextEpoch: number;
  readonly schemaVer: number;
  readonly lastTs: number;
}

export interface TurnCommitPlan {
  readonly signalId: string;
  readonly terminalStatus: "committed" | "dlq";
  readonly cancelTargetPrefix: string;
  readonly cellWrite: TurnCellWritePlan | null;
  readonly cancelMatches: readonly { readonly matchKind: "cancel_key" | "corr_id"; readonly matchValue: string }[];
  readonly childSignals: readonly SignalInsert[];
  readonly ioOutboxItems: readonly IoOutboxInsert[];
  readonly journalRow: JournalInsert;
}

export interface TurnFaultPlan {
  readonly signalId: string;
  readonly nextSignalStatus: "queued" | "dlq" | "cancelled_revoked" | "expired";
  readonly nextDeliverAt: number;
  readonly quarantineCell: { readonly cellType: string; readonly scopeKey: string; readonly partitionKey: string } | null;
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

export type WorkerSandboxModeAdapter = "required" | "cooperative";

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

export type EngineRegistryMessageSpec = Omit<MessageSpecCore, "prefetch" | "requireClean" | "transitions"> & {
  readonly requireClean: boolean;
  readonly transitions: readonly TransitionPair[];
  readonly prefetch: Readonly<Record<string, PrefetchBindingSpec>>;
};

export type EngineRegistrySubscribeSpec = Omit<MessageSpecCore, "prefetch" | "requireClean" | "requireRight" | "transitions"> & {
  readonly requireClean: boolean;
  readonly transitions: readonly TransitionPair[];
};

export interface EngineRegistryCell {
  readonly schemaVer: number;
  readonly concurrency: CellConcurrency;
  readonly requiredRights: readonly string[];
  readonly stateSchema: SchemaNode | null;
  readonly transitions: Readonly<Record<string, readonly TransitionPair[]>>;
  readonly messages: Readonly<Record<string, EngineRegistryMessageSpec>>;
  readonly subscribes: Readonly<Record<string, EngineRegistrySubscribeSpec>>;
  readonly prefetch: Readonly<Record<string, PrefetchBindingSpec>>;
  readonly turnBudgetCeiling: number | null;
}

export type EngineRegistryView = Omit<ViewDefinition, "id" | "sql"> & {
  readonly secretCols: readonly string[];
};

export type EngineRegistryOp = Omit<ResourceOpSpec, "method" | "delivery"> & {
  readonly method: string;
  readonly delivery: "idempotent" | "at_most_once";
};

export interface EngineRegistryResource {
  readonly vaultRefs: readonly VaultRef[];
  readonly operations: Readonly<Record<string, EngineRegistryOp>>;
}

export interface EngineRegistry {
  readonly bundleSha256: string;
  readonly cells: Readonly<Record<string, EngineRegistryCell>>;
  readonly views: Readonly<Record<string, EngineRegistryView>>;
  readonly resources: Readonly<Record<string, EngineRegistryResource>>;
}

export interface EgressFetchRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | undefined;
  readonly httpsOnly: boolean;
  readonly egressHosts?: readonly string[] | undefined;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly maxRedirects?: number | undefined;
}

export type IoSettleStatus = "done" | "failed" | "ambiguous";

export interface FaultInfo {
  readonly code: DiagnosticCode;
  readonly culprit: Culprit;
  readonly reason: string;
  readonly domainError: CapcliDomainError | null;
}

export interface S3SigningCreds {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string | undefined;
  readonly region: string;
  readonly amzDate: string;
}

export type S3TransportRequest = Omit<PinnedHttpRequest, "egressHosts">;

export interface S3TransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export type S3TransportFn = (req: S3TransportRequest) => Promise<S3TransportResponse>;

export type ReadCappedStreamFn = (
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  label: string,
  onOverflow?: () => void,
) => Promise<Uint8Array>;

export interface HttpTransportDeps {
  readonly assertSafeIp: (rawIp: string) => void;
  readonly readCappedStream: ReadCappedStreamFn;
}

export interface WebhookServerDeps {
  readonly readCappedStream: ReadCappedStreamFn;
  readonly nowMs: ClockFn;
}

export interface S3AdapterDeps {
  readonly signRequest: (
    method: string,
    urlStr: string,
    headers: Readonly<Record<string, string>>,
    payloadSha256: string,
    creds: S3SigningCreds,
  ) => Readonly<Record<string, string>>;
  readonly sha256Bytes: (bytes: Uint8Array) => string;
  readonly nowMs: ClockFn;
}

export interface RedirectState {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}

export type PinnedHttpRequest = Omit<EgressFetchRequest, "body" | "maxRedirects"> & { readonly body?: Uint8Array | undefined };
export type PinnedHttpResponse = { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: Uint8Array };
export type PinnedTransportOptions = {
  readonly allowLoopback?: boolean | undefined;
  readonly lookupFn?: ((hostname: string) => Promise<readonly { readonly address: string; readonly family: number }[]>) | undefined;
};
export interface DbSession {
  readonly run: (sql: string, params?: readonly SqlScalar[]) => { readonly changes: number };
  readonly exec: (sql: string) => void;
  readonly get: <T>(sql: string, params?: readonly SqlScalar[]) => T | null;
  readonly all: <T>(sql: string, params?: readonly SqlScalar[]) => readonly T[];
}

export interface VaultOptions {
  readonly backend?: VaultBackend | undefined;
}

export type VaultSecretSource = "env" | "vault_file";

export interface ResolvedVaultSecrets {
  readonly values: Readonly<Record<string, string>>;
  readonly sources: Readonly<Record<string, VaultSecretSource>>;
}
