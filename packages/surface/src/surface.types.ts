import type { JcsObject, RpcRemoteResult, VerbResult } from "@capcli/protocol";
import type {
  AuthenticatedPermit,
  CapcliVerb,
  JournalOutcome,
  Principal,
  ResourceSpec,
  RuntimeEnv,
  ScaffoldTargetKind,
  SchemaNode,
  Taint,
  ViewFenceSpec,
} from "@capcli/protocol";

export type SurfaceTextRenderer = (result: VerbResult, isTty: boolean) => string;

export interface VerbCommandOptions {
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
  readonly sliceCell?: string | undefined;
  readonly seed?: boolean | undefined;
  readonly mirror?: string | undefined;
  readonly refreshSurface?: boolean | undefined;
  readonly fromCorr?: string | undefined;
  readonly toKind?: ScaffoldTargetKind | undefined;
  readonly openapi?: string | undefined;
  readonly ops?: readonly string[] | undefined;
  readonly fetchRemote?: boolean | undefined;
  readonly attention?: boolean | undefined;
  readonly caps?: boolean | undefined;
  readonly drift?: boolean | undefined;
  readonly receipt?: boolean | undefined;
  readonly watch?: boolean | undefined;
  readonly fast?: boolean | undefined;
  readonly contractsOnly?: boolean | undefined;
  readonly inferRights?: boolean | undefined;
  readonly noSurface?: boolean | undefined;
  readonly bundleOut?: string | undefined;
  readonly stageOnly?: boolean | undefined;
  readonly approveId?: string | undefined;
  readonly rejectId?: string | undefined;
  readonly expectedEpoch?: number | undefined;
  readonly dedupKey?: string | undefined;
  readonly wait?: boolean | undefined;
  readonly replayDlq?: string | undefined;
  readonly target?: string | undefined;
  readonly session?: string | undefined;
  readonly forPermit?: string | undefined;
  readonly turns?: boolean | undefined;
  readonly within?: string | undefined;
  readonly outcome?: JournalOutcome | undefined;
  readonly limit?: number | undefined;
  readonly fixture?: string | undefined;
  readonly state?: string | undefined;
  readonly principal?: Principal | undefined;
  readonly taint?: Taint | undefined;
  readonly rights?: readonly string[] | undefined;
  readonly turnBudget?: number | undefined;
  readonly webhook?: string | undefined;
  readonly note?: string | undefined;
  readonly mime?: string | undefined;
  readonly dropPoison?: boolean | undefined;
  readonly resolution?: "ok" | "fail" | undefined;
  readonly payload?: string | undefined;
  readonly recovery?: boolean | undefined;
  readonly webhookAddr?: string | undefined;
  readonly rpcAddr?: string | undefined;
  readonly mcpAddr?: string | undefined;
}

export interface ParsedCommand {
  readonly verb: CapcliVerb;
  readonly positional: readonly string[];
  readonly options: VerbCommandOptions;
}

export interface RemoteControlRpc {
  readonly invokeControlVerb: (endpoint: string, verb: string, payload: JcsObject, permitToken?: string) => Promise<RpcRemoteResult>;
}

export interface UpBindPlan {
  readonly webhookAddr: string;
  readonly rpcAddr?: string | undefined;
  readonly tls?: DaemonTlsOptions | undefined;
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

export interface RpcServerHandle {
  readonly endpoint: string;
  readonly stop: () => Promise<void>;
}

export interface SurfaceContext {
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly storePath: string;
  readonly isTty: boolean;
  readonly endpoint?: string | undefined;
  readonly permitToken?: string | undefined;
  readonly hostUid?: number | undefined;
  readonly preAuth?: AuthenticatedPermit | undefined;
  readonly remoteMode?: boolean | undefined;
  readonly traceId?: string | undefined;
  readonly viewFence?: ViewFenceSpec | undefined;
  readonly onWatchTick?: ((result: VerbResult) => void) | undefined;
}

export interface DaemonTlsOptions {
  readonly cert: string;
  readonly key: string;
  readonly ca?: string | undefined;
}

export interface RpcHttpOptions {
  readonly tls?: DaemonTlsOptions | undefined;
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
  readonly tls?: DaemonTlsOptions | undefined;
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

export type WebhookEntry = { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly require_clean: boolean };
export type MirrorLock = <T>(fn: () => Promise<T>) => Promise<T>;
