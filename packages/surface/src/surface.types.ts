import type { EngineStore, MirrorBinding, ServerSupervisor } from "@capcli/engine";
import type {
  AuthenticatedPermit,
  CommandOptions,
  DiagnosticCode,
  InspectCellResult,
  JcsObject,
  ParsedCommand,
  PermitSummary,
  TransportApp as ProtocolTransportApp,
  RpcErrorPayload,
  RpcRemoteResult,
  RuntimeEnv,
  SourceArchive,
  TlsOptions,
  TransportInvocationResult,
  VerbResult,
  ViewEnvelope,
  ViewFenceSpec,
  ViewSpec,
} from "@capcli/protocol";
import type { CodecInstance, FrameResult, ViewOptions } from "@dyffr/codec";
import type {
  CompiledEntityPolicy,
  CryptoProvider,
  EntityRecord,
  JsonObject,
  ProtocolVersion,
  ScopeMetadata,
  TransportInvocationInput,
} from "@dyffr/contracts";

export type SurfaceTextRenderer = (result: VerbResult, isTty: boolean) => string;

export interface RemoteControlRpc {
  readonly invokeControlVerb: (endpoint: string, verb: string, payload: JcsObject, permitToken?: string) => Promise<RpcRemoteResult>;
}

export interface UpBindPlan {
  readonly webhookAddr: string;
  readonly rpcAddr?: string | undefined;
  readonly tls?: TlsOptions | undefined;
  readonly allow_plaintext_non_loopback?: boolean | undefined;
}

export interface UpCommandEmit {
  readonly render: SurfaceTextRenderer;
  readonly writeLine: (text: string) => void;
}

export type LineErrorFormatter = (error: RpcErrorPayload) => string;

export type RpcLineHandler = (line: string, peerUid: number | null) => Promise<string>;

export interface RpcServerHandle {
  readonly endpoint: string;
  readonly stop: () => Promise<void>;
}

interface SurfaceContextBase {
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly storePath: string;
  readonly isTty: boolean;
  readonly endpoint?: string | undefined;
  readonly permitToken?: string | undefined;
  readonly preAuth?: AuthenticatedPermit | undefined;
  readonly traceId?: string | undefined;
  readonly viewFence?: ViewFenceSpec | undefined;
  readonly onWatchTick?: ((result: VerbResult) => void) | undefined;
  readonly supervisor?: ServerSupervisor | undefined;
  readonly mirror?: MirrorBinding | undefined;
  readonly selfExe?: string | undefined;
}

export interface LocalSurfaceContext extends SurfaceContextBase {
  readonly mode: "local";
  readonly hostUid?: number | undefined;
}

interface RemoteSurfaceContext extends SurfaceContextBase {
  readonly mode: "remote";
  readonly hostUid?: number | undefined;
}

export type SurfaceContext = LocalSurfaceContext | RemoteSurfaceContext;

export interface RpcHttpOptions {
  readonly tls?: TlsOptions | undefined;
  readonly allow_plaintext_non_loopback?: boolean | undefined;
}

export interface DaemonStartOptions extends UpBindPlan {
  readonly env: RuntimeEnv;
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly mirrorUri?: string | undefined;
  readonly recovery?: boolean | undefined;
  readonly selfExe?: string | undefined;
}

export interface DaemonHandle {
  readonly rpcEndpoint: string;
  readonly webhookAddr: string;
  readonly stop: () => Promise<void>;
  readonly waitUntilStopped: () => Promise<void>;
}

export type InspectProjectionDispatch =
  | { readonly kind: "result"; readonly result: VerbResult }
  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject; readonly limit?: number | undefined };

export interface SyncRebuildOutcome {
  readonly quarantinePath: string;
  readonly reason: string;
}

export interface BaselineCandidateRow {
  readonly scope: string;
  readonly state_digest: string;
  readonly cas: string;
  readonly read_epoch: number;
  readonly bundle_sha: string;
}

export interface ScopeMetaCandidateRow {
  readonly scope: string;
  readonly meta_json: string;
}

export interface SyncDbHandle {
  readonly consumeRebuildOutcome: () => SyncRebuildOutcome | null;
  readonly hmacKey: () => Promise<string>;
  readonly getBaseline: (scope: string, stateDigest: string) => CachedBaselineRecord | null;
  readonly getScopeMeta: (scopeOrPrefix: string) => ScopeMetadata | null;
  readonly putState: (meta: ScopeMetadata, record: CachedBaselineRecord) => void;
  readonly close: () => void;
}

export interface SurfaceSyncDbConfig {
  readonly allowRebuild?: boolean | undefined;
  readonly dbPath: string;
  readonly hmacKeyPath: string;
  readonly protocolVer: ProtocolVersion;
  readonly maxBaselinesPerScope: number;
}

export interface CachedBaselineRecord extends BaselineCandidateRow {
  readonly entities: readonly EntityRecord[];
}

export interface SyncScopeMeta {
  readonly viewId: string;
  readonly registryView: ViewSpec;
  readonly policy: CompiledEntityPolicy<EntityRecord>;
  readonly codec: CodecInstance<EntityRecord>;
  readonly scope: string;
}

export interface CapcliTransportDeps
  extends Pick<SurfaceContextBase, "workspaceDir" | "stateDir" | "endpoint" | "onWatchTick" | "supervisor" | "mirror"> {
  readonly store: EngineStore;
  readonly permitToken: string | undefined;
  readonly trustedUid?: number | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly isTty: boolean;
  readonly syncDb: SurfaceSyncDbConfig;
  readonly syncDbHandle: SyncDbHandle;
  readonly mode: "local" | "remote";
  readonly readonlyStore?: boolean | undefined;
  readonly renderText?: SurfaceTextRenderer | undefined;
}

export interface VerbRouteEnv {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly ctx: SurfaceContext;
  readonly parsed: ParsedCommand;
  readonly auth: AuthenticatedPermit;
  readonly effectiveTty: boolean;
  readonly remoteArchive?: SourceArchive | undefined;
}

export interface SyncSnapshotPayload extends Omit<ViewEnvelope, "result_sha256"> {
  readonly result_sha256?: string | undefined;
}

export interface SyncSession {
  readonly protocolVer: ProtocolVersion;
  readonly principal: string;
  readonly scopeKey: string;
  readonly crypto: CryptoProvider;
  readonly syncDb: SyncDbHandle;
  readonly active_bundle_sha: string;
}

export interface SyncReadCycleInput {
  readonly session: SyncSession;
  readonly viewId: string;
  readonly params: JsonObject;
  readonly currWriteSeq: number;
  readonly view: ViewOptions;
  readonly sinceToken?: string | undefined;
  readonly haveToken?: string | undefined;
  readonly loadSnapshot: () => Promise<SyncSnapshotPayload>;
}

export interface SyncReadCycleResult extends Omit<ViewEnvelope, "items" | "read_epoch" | "result_sha256"> {
  readonly frame: FrameResult;
}

export type EmitPreFlightResult =
  | { readonly ok: true; readonly scopeKey: string; readonly scopeMeta: ScopeMetadata; readonly viewFence?: ViewFenceSpec | undefined }
  | {
      readonly ok: false;
      readonly code: DiagnosticCode;
      readonly message: string;
      readonly divergenceText: string;
      readonly nextToken: string | null;
    };

export type CommandRunOutcome =
  | { readonly kind: "ok"; readonly result: VerbResult; readonly opts: CommandOptions; readonly effectiveTty: boolean }
  | { readonly kind: "conflict"; readonly result: TransportInvocationResult };

export interface SyncCycleActor {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly principal: string;
  readonly scopeKey: string;
  readonly effectiveTty: boolean;
  readonly limit?: number | undefined;
}

export type TransportApp = ProtocolTransportApp<TransportInvocationInput>;

export type CoveragePermitInput = Pick<AuthenticatedPermit, "id" | "principal" | "taint" | "scope_key" | "rights">;

export type CellCoverageSummary = InspectCellResult["coverage"] & {
  readonly total: number;
  readonly perMessage: Readonly<Record<string, { readonly covered: boolean; readonly missing_right?: string }>>;
};

export interface DerivedRemedy {
  readonly remedy: string;
  readonly next_command: string;
}

export interface InspectPermitResult {
  readonly permit: PermitSummary;
}

export type InspectTargetResolution =
  | { readonly kind: "cell"; readonly cellId: string }
  | { readonly kind: "turn"; readonly turnId: string }
  | { readonly kind: "corr"; readonly corrId: string }
  | { readonly kind: "permit"; readonly permitId: string }
  | { readonly kind: "session"; readonly sessionId: string }
  | { readonly kind: "resource_meta"; readonly resourceId: string }
  | { readonly kind: "view_meta"; readonly viewId: string }
  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject };
