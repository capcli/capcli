import type { CliEnvelope, JcsObject, OutputFormat, Principal, RuntimeEnv, Taint } from "@capcli/protocol";
import type { DyffrSyncFormat } from "@dyffr/cli";
import type { MerkleTrie } from "@dyffr/merkle";

export type CapcliVerb = "init" | "status" | "inspect" | "query" | "emit" | "verify" | "apply" | "permit" | "data" | "up" | "down" | "mcp";

export type DefaultViewId = "overview" | "subsequences" | "diagnostic_trace" | "primitive_failures" | "primitive_cost";

export type ScaffoldTargetKind = "cell" | "scenario" | "fixture" | "mock";

export interface VerbCommandOptions {
  readonly env?: RuntimeEnv | undefined;
  readonly json?: boolean | undefined;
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
  readonly ifState?: string | undefined;
  readonly dedupKey?: string | undefined;
  readonly wait?: boolean | undefined;
  readonly replayDlq?: string | undefined;
  readonly target?: string | undefined;
  readonly format?: DyffrSyncFormat | undefined;
  readonly since?: string | undefined;
  readonly fields?: readonly string[] | undefined;
  readonly budget?: number | undefined;
  readonly after?: string | undefined;
  readonly have?: string | undefined;
  readonly repair?: boolean | undefined;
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
}

export interface ParsedCommand {
  readonly verb: CapcliVerb;
  readonly positional: readonly string[];
  readonly options: VerbCommandOptions;
}

export interface SyncCacheState {
  readonly dbPath: string;
  readonly readEpoch: number;
  readonly activeBundleSha: string | null;
  readonly lastTrie?: MerkleTrie | undefined;
}

export interface RpcFrame {
  readonly verb: CapcliVerb;
  readonly payload: JcsObject;
  readonly format?: OutputFormat | undefined;
  readonly scopeKey?: string | undefined;
  readonly intent?: string | undefined;
  readonly responseEnvelope?: CliEnvelope | undefined;
}

export interface RpcServerHandle {
  readonly endpoint: string;
  readonly stop: () => Promise<void>;
}

export interface SurfaceContext {
  readonly workspaceDir: string;
  readonly storePath: string;
  readonly outputFormat: OutputFormat;
  readonly isTty: boolean;
  readonly endpoint?: string | undefined;
  readonly permitToken?: string | undefined;
}

export type PermitSubcommand = "list" | "inspect" | "grant" | "revoke" | "secret-set" | "secret-reload" | "approve";

export type DataSubcommand = "backup" | "restore" | "blob-put" | "blob-get" | "repair" | "reconcile-io";

export interface DaemonStartOptions {
  readonly env: RuntimeEnv;
  readonly mirrorUri?: string | undefined;
  readonly webhookAddr: string;
  readonly rpcAddr?: string | undefined;
  readonly recovery?: boolean | undefined;
}

export interface DaemonHandle {
  readonly rpcEndpoint: string;
  readonly webhookAddr: string;
  readonly stop: () => Promise<void>;
}
