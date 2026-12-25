import type {
  AuthenticatedPermit,
  JcsObject,
  JournalOutcome,
  Principal,
  ResourceSpec,
  RpcRemoteResult,
  RuntimeEnv,
  ScaffoldTargetKind,
  SchemaNode,
  Taint,
  TlsOptions,
  VerbResult,
  ViewFenceSpec,
} from "@capcli/protocol";

/** Canonical verb outcome lives in protocol cli-view; re-exported for surface consumers. */
export type { VerbFailure, VerbResult } from "@capcli/protocol";

export type SurfaceTextRenderer = (result: VerbResult, isTty: boolean) => string;

/** Flags accepted on every verb (protocol command-contract universal specs). */
export interface SharedCommandOptions {
  readonly env?: RuntimeEnv | undefined;
  readonly permit?: string | undefined;
  readonly scopeKey?: string | undefined;
  readonly intent?: string | undefined;
  readonly corrId?: string | undefined;
  readonly pick?: string | undefined;
  readonly out?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly confirm?: boolean | undefined;
  readonly quiet?: boolean | undefined;
  readonly noColor?: boolean | undefined;
  readonly help?: boolean | undefined;
  /** Audit session label; flag-valid on status/inspect/emit, carried for audit meta. */
  readonly session?: string | undefined;
}

export interface InitCommandOptions extends SharedCommandOptions {
  readonly sliceCell?: string | undefined;
  readonly seed?: boolean | undefined;
  readonly mirror?: string | undefined;
  readonly refreshSurface?: boolean | undefined;
  readonly fromCorr?: string | undefined;
  readonly toKind?: ScaffoldTargetKind | undefined;
  readonly openapi?: string | undefined;
  readonly ops?: readonly string[] | undefined;
  readonly fetchRemote?: boolean | undefined;
  readonly rpcAddr?: string | undefined;
}

export interface UpCommandOptions extends SharedCommandOptions {
  readonly mirror?: string | undefined;
  readonly recovery?: boolean | undefined;
  readonly webhookAddr?: string | undefined;
  readonly rpcAddr?: string | undefined;
}

export interface DownCommandOptions extends SharedCommandOptions {
  readonly mirror?: string | undefined;
}

export interface McpCommandOptions extends SharedCommandOptions {
  readonly mcpAddr?: string | undefined;
}

export interface StatusCommandOptions extends SharedCommandOptions {
  readonly sliceCell?: string | undefined;
  readonly attention?: boolean | undefined;
  readonly caps?: boolean | undefined;
  readonly drift?: boolean | undefined;
  readonly receipt?: boolean | undefined;
  readonly watch?: boolean | undefined;
}

export type InspectCommandOptions = SharedCommandOptions & {
  readonly forPermit?: string | undefined;
  readonly turns?: boolean | undefined;
  readonly within?: string | undefined;
  readonly outcome?: JournalOutcome | undefined;
  readonly limit?: number | undefined;
};

export type QueryCommandOptions = SharedCommandOptions;

export interface EmitCommandOptions extends SharedCommandOptions {
  readonly target?: string | undefined;
  readonly expectedEpoch?: number | undefined;
  readonly dedupKey?: string | undefined;
  readonly wait?: boolean | undefined;
  readonly replayDlq?: string | undefined;
  readonly fixture?: string | undefined;
  readonly state?: string | undefined;
}

export interface VerifyCommandOptions extends SharedCommandOptions {
  readonly sliceCell?: string | undefined;
  readonly fast?: boolean | undefined;
  readonly contractsOnly?: boolean | undefined;
  readonly inferRights?: boolean | undefined;
  readonly noSurface?: boolean | undefined;
  readonly bundleOut?: string | undefined;
}

export interface ApplyCommandOptions extends SharedCommandOptions {
  readonly stageOnly?: boolean | undefined;
  readonly approveId?: string | undefined;
  readonly rejectId?: string | undefined;
}

export interface PermitCommandOptions extends SharedCommandOptions {
  readonly principal?: Principal | undefined;
  readonly taint?: Taint | undefined;
  readonly rights?: readonly string[] | undefined;
  readonly turnBudget?: number | undefined;
  readonly webhook?: string | undefined;
  readonly note?: string | undefined;
  readonly wait?: boolean | undefined;
  readonly dedupKey?: string | undefined;
}

export interface DataCommandOptions extends SharedCommandOptions {
  readonly mime?: string | undefined;
  readonly dropPoison?: boolean | undefined;
  readonly resolution?: "ok" | "fail" | undefined;
  readonly payload?: string | undefined;
}

/** Discriminated parsed command: options shape is fixed by `verb`. */
export type ParsedCommand =
  | { readonly verb: "init"; readonly positional: readonly string[]; readonly options: InitCommandOptions }
  | { readonly verb: "up"; readonly positional: readonly string[]; readonly options: UpCommandOptions }
  | { readonly verb: "down"; readonly positional: readonly string[]; readonly options: DownCommandOptions }
  | { readonly verb: "mcp"; readonly positional: readonly string[]; readonly options: McpCommandOptions }
  | { readonly verb: "status"; readonly positional: readonly string[]; readonly options: StatusCommandOptions }
  | { readonly verb: "inspect"; readonly positional: readonly string[]; readonly options: InspectCommandOptions }
  | { readonly verb: "query"; readonly positional: readonly string[]; readonly options: QueryCommandOptions }
  | { readonly verb: "emit"; readonly positional: readonly string[]; readonly options: EmitCommandOptions }
  | { readonly verb: "verify"; readonly positional: readonly string[]; readonly options: VerifyCommandOptions }
  | { readonly verb: "apply"; readonly positional: readonly string[]; readonly options: ApplyCommandOptions }
  | { readonly verb: "permit"; readonly positional: readonly string[]; readonly options: PermitCommandOptions }
  | { readonly verb: "data"; readonly positional: readonly string[]; readonly options: DataCommandOptions };

export type CommandOptions = ParsedCommand["options"];

export interface RemoteControlRpc {
  readonly invokeControlVerb: (endpoint: string, verb: string, payload: JcsObject, permitToken?: string) => Promise<RpcRemoteResult>;
}

export interface UpBindPlan {
  readonly webhookAddr: string;
  readonly rpcAddr?: string | undefined;
  readonly tls?: TlsOptions | undefined;
  readonly allowPlaintextNonLoopback?: boolean | undefined;
}

export interface UpCommandEmit {
  readonly render: SurfaceTextRenderer;
  readonly writeLine: (text: string) => void;
}

export type LineErrorFormatter = (msg: string, code?: string, retryable?: boolean) => string;

export interface RpcGate {
  readonly tryAcquire: () => (() => void) | null;
}

export interface RpcSocketDeps {
  readonly createGate: (max: number) => RpcGate;
  readonly drainActive: (active: ReadonlySet<Promise<void>>) => Promise<void>;
}

/** RPC line handler; peerUid is the kernel peer credential on unix sockets, null on HTTP. */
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
}

/** In-process dispatch. `hostUid` is this process's own uid. */
export interface LocalSurfaceContext extends SurfaceContextBase {
  readonly mode: "local";
  readonly hostUid?: number | undefined;
}

/**
 * Daemon RPC dispatch. `hostUid` is the kernel peer uid of the unix
 * socket connection (runtime peerUid()), never a client-supplied value;
 * undefined when the transport has no kernel peer credential (HTTP).
 */
export interface RemoteSurfaceContext extends SurfaceContextBase {
  readonly mode: "remote";
  readonly hostUid?: number | undefined;
}

export type SurfaceContext = LocalSurfaceContext | RemoteSurfaceContext;

export interface RpcHttpOptions {
  readonly tls?: TlsOptions | undefined;
  readonly allowPlaintextNonLoopback?: boolean | undefined;
}

export interface DaemonStartOptions {
  readonly env: RuntimeEnv;
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly mirrorUri?: string | undefined;
  readonly webhookAddr: string;
  readonly rpcAddr?: string | undefined;
  readonly recovery?: boolean | undefined;
  readonly tls?: TlsOptions | undefined;
  readonly allowPlaintextNonLoopback?: boolean | undefined;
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

export type WebhookEntry = { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean };
export type MirrorLock = <T>(fn: () => Promise<T>) => Promise<T>;
