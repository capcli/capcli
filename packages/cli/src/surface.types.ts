import type { EngineStoreHandle } from "@capcli/engine";
import type { Diagnostic, ExitCode, JcsObject, OutputFormat, Principal, RegistryViewColumn, RuntimeEnv, Taint } from "@capcli/protocol";
import type { TransportFramePayload } from "@dyffr/contracts";

export type CapcliVerb = "init" | "status" | "inspect" | "query" | "emit" | "verify" | "apply" | "permit" | "data" | "up" | "down" | "mcp";

export type DefaultViewId = "overview" | "subsequences" | "diagnostic_trace" | "primitive_failures" | "primitive_cost";

export type ScaffoldTargetKind = "cell" | "scenario" | "fixture" | "mock";

export interface VerbResult {
  readonly verb: CapcliVerb;
  readonly stateModified: boolean;
  readonly data: JcsObject;
  readonly entities?: readonly JcsObject[] | undefined;
  readonly keyField?: string | undefined;
  readonly viewColumns?: readonly RegistryViewColumn[] | undefined;
  readonly readEpoch?: number | undefined;
  readonly bundleSha?: string | undefined;
  readonly syncFrame?: TransportFramePayload | undefined;
  readonly isTtyRender?: boolean | undefined;
  readonly nextCommand: string;
}

export interface VerbCommandOptions {
  readonly env?: RuntimeEnv | undefined;
  readonly ifState?: string | undefined;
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
  readonly inferFromProbe?: string | undefined;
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
  readonly principal?: Principal | undefined;
  readonly taint?: Taint | undefined;
  readonly rights?: readonly string[] | undefined;
  readonly turnBudget?: number | undefined;
  readonly webhookResource?: string | undefined;
  readonly note?: string | undefined;
  readonly mime?: string | undefined;
  readonly dropPoison?: boolean | undefined;
  readonly resolution?: "ok" | "fail" | undefined;
  readonly payloadJson?: string | undefined;
  readonly recovery?: boolean | undefined;
  readonly webhookAddr?: string | undefined;
  readonly rpcAddr?: string | undefined;
}

export interface ParsedCommand {
  readonly verb: CapcliVerb;
  readonly positional: readonly string[];
  readonly options: VerbCommandOptions;
}

export interface ExtractedShellArgs {
  readonly passthroughArgv: readonly string[];
  readonly permitToken?: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly verb: CapcliVerb;
  readonly positional: readonly string[];
  readonly options: VerbCommandOptions;
}

export interface RpcFrame {
  readonly verb: CapcliVerb;
  readonly payload: JcsObject;
  readonly format?: OutputFormat | undefined;
  readonly scopeKey?: string | undefined;
  readonly intent?: string | undefined;
  readonly response?: VerbResult | undefined;
}

export interface RpcServerHandle {
  readonly endpoint: string;
  readonly stop: () => Promise<void>;
}

export interface SurfaceContext {
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly storePath: string;
  readonly outputFormat: OutputFormat;
  readonly isTty: boolean;
  readonly endpoint?: string | undefined;
  readonly permitToken?: string | undefined;
  readonly peerUid?: number | undefined;
  readonly hostUid?: number | undefined;
}

export type CaughtFailure =
  | { readonly kind: "capcli"; readonly diagnostic: Diagnostic; readonly exitCode: ExitCode }
  | { readonly kind: "viewsig"; readonly code: string; readonly message: string }
  | { readonly kind: "other"; readonly message: string };

export type PermitSubcommand = "list" | "inspect" | "grant" | "revoke" | "secret-set" | "secret-reload" | "approve";

export type DataSubcommand = "backup" | "restore" | "blob-put" | "blob-get" | "repair" | "reconcile-io";

export interface DaemonStartOptions {
  readonly env: RuntimeEnv;
  readonly stateDir: string;
  readonly mirrorUri?: string | undefined;
  readonly webhookAddr: string;
  readonly rpcAddr?: string | undefined;
  readonly recovery?: boolean | undefined;
}

export interface DaemonHandle {
  readonly rpcEndpoint: string;
  readonly webhookAddr: string;
  readonly stop: () => Promise<void>;
  readonly waitUntilStopped: () => Promise<void>;
}

export type VerbDispatcher = (ctx: SurfaceContext, parsed: ParsedCommand, existingStore?: EngineStoreHandle) => Promise<VerbResult>;
