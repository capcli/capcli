import type { MirrorBinding, ServerSupervisor } from "@capcli/engine";
import type {
  AuthenticatedPermit,
  JcsObject,
  ResourceSpec,
  RpcRemoteResult,
  RuntimeEnv,
  SchemaNode,
  TlsOptions,
  VerbResult,
  ViewFenceSpec,
} from "@capcli/protocol";

export type SurfaceTextRenderer = (result: VerbResult, isTty: boolean) => string;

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

export type RpcLineHandler = (line: string, peerUid: number | null) => Promise<string>;

export interface RpcServerHandle {
  readonly endpoint: string;
  readonly stop: () => Promise<void>;
}

export interface SurfaceContextBase {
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

export type WebhookEntry = { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean };
export type MirrorLock = <T>(fn: () => Promise<T>) => Promise<T>;

export interface DaemonRuntimeSnapshot {
  readonly activeBundleSha: string | null;
  readonly journalArchiveDir: string | null;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly webhooks: readonly WebhookEntry[];
}
