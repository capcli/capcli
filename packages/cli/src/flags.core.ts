import { type CliEnvelope, type OutputFormat, type Principal, UnimplementedError } from "@capcli/protocol";
import type {
  DaemonHandle,
  DaemonStartOptions,
  DataSubcommand,
  DyffrTransportApp,
  ParsedCommand,
  PermitSubcommand,
  RpcFrame,
  RpcServerHandle,
  VerbCommandOptions,
} from "./surface.types";

export function rejectBannedFlagsCore(_argv: readonly string[]): void {
  throw new UnimplementedError("surface.rejectBannedFlags");
}

export function resolveOutputModeCore(_requested: OutputFormat, _principal: Principal, _isTty: boolean): OutputFormat {
  throw new UnimplementedError("surface.resolveOutputMode");
}

export function createTransportAppCore(_storePath: string, _defaultFormat: OutputFormat): DyffrTransportApp {
  throw new UnimplementedError("surface.createTransportApp");
}

export function parseSyncCliArgsCore(_argv: readonly string[], _isTty: boolean): void {
  throw new UnimplementedError("surface.parseSyncCliArgs");
}

export function resolveRpcEndpointCore(_cliEnv?: string, _envEndpoint?: string, _rootEndpoint?: string): string {
  throw new UnimplementedError("rpc.resolveEndpoint");
}

export function dispatchRpcClientCore(_endpoint: string, _frame: RpcFrame, _permitToken?: string): CliEnvelope {
  throw new UnimplementedError("rpc.invoke");
}

export function buildRpcHandshakeCore(_dbPath: string, _socketPath: string, _httpsAddr?: string): RpcServerHandle {
  throw new UnimplementedError("rpc.startListener");
}

export function parseVerbCommandCore(_argv: readonly string[]): ParsedCommand {
  throw new UnimplementedError("surface.parseVerb");
}

export function buildStatusSnapshotCore(_dbPath: string, _options: VerbCommandOptions): CliEnvelope {
  throw new UnimplementedError("surface.buildStatus");
}

export function buildDaemonLoopCore(_dbPath: string, _opts: DaemonStartOptions, _rpcEndpoint: string, _webhookAddr: string): DaemonHandle {
  throw new UnimplementedError("daemon.start");
}

export function runPermitActionCore(_dbPath: string, _sub: PermitSubcommand, _target: string, _options: VerbCommandOptions): CliEnvelope {
  throw new UnimplementedError("permit.verb");
}

export function runDataActionCore(_dbPath: string, _sub: DataSubcommand, _target: string, _options: VerbCommandOptions): CliEnvelope {
  throw new UnimplementedError("data.verb");
}
