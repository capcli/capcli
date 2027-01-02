import type { EngineStore, MirrorBinding, ServerSupervisor } from "@capcli/engine";
import type {
  AuthenticatedPermit,
  CommandOptions,
  DiagnosticCode,
  InspectCellResult,
  JcsObject,
  ParsedCommand,
  PermitSummary,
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

export type SurfaceTextRenderer = (result: VerbResult, is_tty: boolean) => string;

export interface RemoteControlRpc {
  readonly invoke_control_verb: (endpoint: string, verb: string, payload: JcsObject, permit_token?: string) => Promise<RpcRemoteResult>;
}

export interface UpBindPlan {
  readonly webhook_addr: string;
  readonly rpc_addr?: string | undefined;
  readonly tls?: TlsOptions | undefined;
  readonly allow_plaintext_non_loopback?: boolean | undefined;
}

export interface UpCommandEmit {
  readonly render: SurfaceTextRenderer;
  readonly write_line: (text: string) => void;
}

export type LineErrorFormatter = (error: RpcErrorPayload) => string;

export type RpcLineHandler = (line: string, peerUid: number | null) => Promise<string>;

export interface RpcServerHandle {
  readonly endpoint: string;
  readonly stop: () => Promise<void>;
}

interface SurfaceContextBase {
  readonly workspace_dir: string;
  readonly state_dir: string;
  readonly store_path: string;
  readonly is_tty: boolean;
  readonly endpoint?: string | undefined;
  readonly permit_token?: string | undefined;
  readonly pre_auth?: AuthenticatedPermit | undefined;
  readonly trace_id?: string | undefined;
  readonly view_fence?: ViewFenceSpec | undefined;
  readonly on_watch_tick?: ((result: VerbResult) => void) | undefined;
  readonly supervisor?: ServerSupervisor | undefined;
  readonly mirror?: MirrorBinding | undefined;
  readonly self_exe?: string | undefined;
}

export interface LocalSurfaceContext extends SurfaceContextBase {
  readonly mode: "local";
  readonly host_uid?: number | undefined;
}

interface RemoteSurfaceContext extends SurfaceContextBase {
  readonly mode: "remote";
  readonly host_uid?: number | undefined;
}

export type SurfaceContext = LocalSurfaceContext | RemoteSurfaceContext;

export interface RpcHttpOptions {
  readonly tls?: TlsOptions | undefined;
  readonly allow_plaintext_non_loopback?: boolean | undefined;
}

export interface DaemonStartOptions extends UpBindPlan {
  readonly env: RuntimeEnv;
  readonly workspace_dir: string;
  readonly state_dir: string;
  readonly mirror_uri?: string | undefined;
  readonly recovery?: boolean | undefined;
  readonly self_exe?: string | undefined;
}

export interface DaemonHandle {
  readonly rpc_endpoint: string;
  readonly webhook_addr: string;
  readonly stop: () => Promise<void>;
  readonly wait_until_stopped: () => Promise<void>;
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
  readonly allow_rebuild?: boolean | undefined;
  readonly db_path: string;
  readonly hmac_key_path: string;
  readonly protocol_ver: ProtocolVersion;
  readonly max_baselines_per_scope: number;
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
  extends Pick<SurfaceContextBase, "workspace_dir" | "state_dir" | "endpoint" | "on_watch_tick" | "supervisor" | "mirror"> {
  readonly store: EngineStore;
  readonly permit_token: string | undefined;
  readonly trusted_uid?: number | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly is_tty: boolean;
  readonly sync_db: SurfaceSyncDbConfig;
  readonly sync_db_handle: SyncDbHandle;
  readonly mode: "local" | "remote";
  readonly readonly_store?: boolean | undefined;
  readonly render_text?: SurfaceTextRenderer | undefined;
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
  readonly protocol_ver: ProtocolVersion;
  readonly principal: string;
  readonly scopeKey: string;
  readonly crypto: CryptoProvider;
  readonly sync_db: SyncDbHandle;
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
  | { readonly ok: true; readonly scopeKey: string; readonly scopeMeta: ScopeMetadata; readonly view_fence?: ViewFenceSpec | undefined }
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
