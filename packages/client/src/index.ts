export { normalizeBindAddr, normalizeRpcAddr } from "./addr.core.js";
export { type BinSpec, runBinMain, startBin, startRemoteBin } from "./bin-main.wire.js";
export { HELP_ENV_LINES, buildCliHelpText, buildRemoteCliHelpText } from "./cli-help.core.js";
export {
  type ArgvFlagValue,
  CliFlagError,
  type MetaAction,
  type ShellCommand,
  type ParsedTransportCommand,
  type ShellInvocation,
  type ShellParseOptions,
  type TransportCommandCatalog,
  beforeDashDash,
  flagNameOf,
  parseCommand,
  parseMetaAction,
  parseShellInvocation,
  parseTransportCommandArgv,
  readArgvFlagValue,
  rejectBannedFlags,
  scanBinMeta,
  scanOutputFormat,
  shortFlagHint,
  toShellCommand,
  validateAxisRequest,
  wantsJsonFormat,
  wantsVersion,
  wireStr,
} from "./cli-parse.core.js";
export { type ServeTransportCliOptions, serveTransportCli } from "./cli-serve.wire.js";
export { type ControlEmitSpec, emitControlResult } from "./control-emit.wire.js";
export { adaptDyffrApp } from "./dyffr-app.adapter.js";
export { extractCapcliShellArgs, parseMcpHttpAddr, rpcTlsOptionsFromWire } from "./flag-values.core.js";
export { formatCapsResult, formatControlResult, formatDrift, formatDryRun, formatSurfaceResult, formatVerify } from "./format.core.js";
export {
  formatInspectCell,
  formatInspectCorr,
  formatInspectResource,
  formatInspectSession,
  formatInspectTurn,
} from "./format-inspect.core.js";
export { resolveInlineJsonArg } from "./inline-json.wire.js";
export { type ShellMainSpec, resolveShellHeaders, runMcpWithApp, runShellMain } from "./main-shell.wire.js";
export { type McpHttpServeOptions, serveMcpHttp } from "./mcp-http.wire.js";
export { serveMcpStdio } from "./mcp-stdio.wire.js";
export type { McpHttpAddr, McpHttpOptions, McpHttpServerHandle, ServeMcpOptions } from "./mcp.types.js";
export {
  type OutFileRequestShape,
  deliverBlobPutResult,
  deliverRemoteResult,
  hasRequestedOutFile,
  requestedOutFile,
  writeRequestedOutFile,
} from "./output-delivery.wire.js";
export { createRemoteTransportApp } from "./remote-app.wire.js";
export { runRemoteMain } from "./remote-main.wire.js";
export { handleRemoteBlobPut } from "./rpc-blob.wire.js";
export { invokeRpcControlVerb, invokeRpcSocket, uploadBlob } from "./rpc-client.wire.js";
export { mapSurfaceFailure } from "./rpc-corr.wire.js";
export { resolveRemoteEndpoint, resolveRpcEndpoint } from "./rpc-endpoint.wire.js";
export type { RpcInvokeOptions } from "./rpc-error.core.js";
export type { RemoteClientContext, RpcTlsFlagOptions } from "./shell.types.js";
export { readStdinText, writePrimaryFrame } from "./stdio.wire.js";
export type { AxisFlags, BlobPutResult, TransportApp, TransportInvocationInput, TransportProgressEvent } from "./transport.types.js";
