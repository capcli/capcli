import type { CliEnvelope, JcsObject, OutputFormat, RuntimeEnv } from "@capcli/protocol";
import type { ParsedCliInvocation, serveCli } from "@dyffr/cli";
import type { bindEntityPolicy, createCodec, projectSync } from "@dyffr/codec";
import type { MerkleTrie } from "@dyffr/merkle";
import type { parseToken } from "@dyffr/viewsig";

export type DyffrTransportApp = Parameters<typeof serveCli>[0];
export type DyffrInvocationInput = Parameters<DyffrTransportApp["invoke"]>[0];
export type DyffrInvocationResult = Awaited<ReturnType<DyffrTransportApp["invoke"]>>;
export type DyffrAxisFlags = ParsedCliInvocation["sync"];
export type DyffrFramePayload = NonNullable<DyffrInvocationResult["frame"]>;
export type DyffrCompiledPolicy = ReturnType<typeof bindEntityPolicy>;
export type DyffrCodecOptions = Parameters<typeof createCodec>[1];
export type DyffrCryptoProvider = Parameters<typeof projectSync>[2];
export type DyffrParsedToken = ReturnType<typeof parseToken>;

export type CapcliVerb = "init" | "status" | "inspect" | "query" | "emit" | "verify" | "apply" | "permit" | "data" | "up" | "down" | "mcp";

export interface VerbCommandOptions {
  readonly env?: RuntimeEnv | undefined;
  readonly scopeKey?: string | undefined;
  readonly intent?: string | undefined;
  readonly corrId?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly confirm?: boolean | undefined;
  readonly sliceCell?: string | undefined;
  readonly stageOnly?: boolean | undefined;
  readonly approveId?: string | undefined;
  readonly rejectId?: string | undefined;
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
