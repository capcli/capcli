export { normalizeRpcAddr, normalizeBindAddr } from "./addr.core.js";
export { buildTransportCommands } from "./transport-commands.core.js";
export { isAgentHarnessEnv } from "./session-policy.core.js";
export { resolveEffectiveTty, resolveSessionId } from "./session-policy.core.js";
export { assertTokenCage } from "./token-cage.core.js";
export { TRANSPORT_CAPABILITIES } from "./transport-commands.core.js";

export { classifyErrorInstance, mapWaitFailure } from "./error-classify.core.js";
export { buildDivergenceConflict, buildTransportOkResult, mapTransportFailure, toRpcErrorLine } from "./error-frame.core.js";

export { decodeTransportResult } from "./rpc-codec.core.js";
export { buildWireTransportEnvelope } from "./rpc-codec.core.js";
export { encodeTransportResult } from "./rpc-codec.core.js";

export { formatControlResult, formatCapsResult } from "./format.core.js";
export { formatInspectCell, formatInspectTurn } from "./format-inspect.core.js";
export { formatInspectSession, formatInspectCorr } from "./format-inspect.core.js";
export { formatInspectResource } from "./format-inspect.core.js";
export { formatDrift } from "./format.core.js";
export { formatDryRun, formatVerify } from "./format.core.js";
export { formatSurfaceResult } from "./format.core.js";

export { extractCapcliShellArgs } from "./flag-values.core.js";
export { parseMcpHttpAddr } from "./flag-values.core.js";
export { rpcTlsOptionsFromWire } from "./flag-values.core.js";
export { collectWorktreeArchive } from "./archive.wire.js";
export { decodeTransportArchive } from "./archive.wire.js";
export { encodeTransportArchive } from "./archive.wire.js";
export { resolveBlobRefsAsync } from "./archive.wire.js";
export { resolveClientPayloadInput } from "./archive.wire.js";

export { createRemoteTransportApp, invokeRpcControlVerb, invokeRpcSocket } from "./rpc-transport.wire.js";

export { resolveRpcEndpoint, resolveRemoteEndpoint } from "./rpc-endpoint.wire.js";

export { extractErrorInfo } from "./runtime.adapter.js";

export { writePrimaryFrame } from "./stdio.adapter.js";
export { readStdinText } from "./stdio.adapter.js";
export { readStdinLines } from "./stdio.adapter.js";

export { serveDyffrCli } from "./cli-serve.wire.js";
export { mapSurfaceFailure } from "./rpc-corr.wire.js";
export { resolveInlineJsonArg } from "./inline-json.wire.js";
export type { RawHttpRequest, RawHttpResponse, RawHttpServerHandle } from "@capcli/protocol";
export { serveMcpAdapter } from "./mcp-stdio.wire.js";
export { type McpHttpServeOptions, serveMcpHttpAdapter } from "./mcp-http.wire.js";
export { runRemoteMain, runRemoteMcpServer } from "./remote-main.wire.js";
export type { CaughtFailure, VerbResult } from "@capcli/protocol";
export type { CapsCellEntry, CapsCoverage, CapsResourceEntry, CapsResult } from "@capcli/protocol";
export type { DriftEntry, FixtureDryRunResult, InspectCellResult, InspectCorrResult } from "@capcli/protocol";
export type { InspectCorrSignal, InspectHandleEntry, InspectResourceResult, InspectSessionResult } from "@capcli/protocol";
export type { InspectTurnResult, RegistryResourceEntry, RpcRemoteResult, SurfacePresentation } from "@capcli/protocol";
export type { VerifyPresentation } from "@capcli/protocol";
export type { ExtractedShellArgs, RemoteClientContext, RpcTlsFlagOptions } from "./shell.types.js";
export type { MetaAction } from "@capcli/protocol";
export type { McpHttpAddr, McpHttpOptions, McpHttpServerHandle, ServeMcpOptions } from "./mcp.types.js";
export { runBinMain, startBinAdapter, startRemoteBinAdapter } from "./bin-main.wire.js";
export { binEnv, binIsTty } from "./bin-main.wire.js";
export type { BinSpec } from "./bin-main.wire.js";
export { emitControlResult, type ControlEmitSpec } from "./control-emit.wire.js";
export { resolveShellHeaders, runMcpServer, runMcpWithApp, runShellMain, wireString } from "./main-shell.wire.js";
export type { ShellMainSpec } from "./main-shell.wire.js";
