export { normalizeBindAddr, parseMcpHttpAddr, rpcTlsOptionsFromWire } from "./addr.core.js";
export { type BinSpec, runBinMain, startBin, startRemoteBin } from "./bin-main.wire.js";
export {
  type ShellInvocation,
  parseMetaAction,
  parseShellInvocation,
  rejectBannedFlags,
  scanBinMeta,
  scanOutputFormat,
  validateShellInvocation,
  wantsJsonFormat,
  wantsVersion,
} from "./cli-parse.core.js";
export { serveTransportCli } from "./cli-serve.wire.js";
export type { BlobPutResult, TransportApp } from "./client.types.js";
export { HELP_ENV_LINES, emitControlResult } from "./control-emit.wire.js";
export { formatCapsResult, formatControlResult, formatDrift, formatDryRun, formatSurfaceResult, formatVerify } from "./format.core.js";
export {
  formatInspectCell,
  formatInspectCorr,
  formatInspectResource,
  formatInspectSession,
  formatInspectTurn,
} from "./format-inspect.core.js";
export {
  type ShellDispatch,
  type ShellMainSpec,
  prepareShellDispatch,
  resolveShellHeaders,
  runMcpWithApp,
  runShellMain,
  serveShellApp,
} from "./main-shell.wire.js";
export { serveMcpHttp } from "./mcp-http.wire.js";
export { serveMcpStdio } from "./mcp-stdio.wire.js";
export type { McpHttpAddr, McpHttpOptions, McpHttpServerHandle, ServeMcpOptions, TransportAuthOptions } from "./mcp.types.js";
export { deliverBlobPutResult, deliverRemoteResult, requestedOutFile, writeRequestedOutFile } from "./output-delivery.wire.js";
export { createRemoteTransportApp } from "./remote-app.wire.js";
export { runRemoteMain } from "./remote-main.wire.js";
export { resolveInlineJsonArg } from "./rpc-arg-resolve.wire.js";
export { handleRemoteBlobPut } from "./rpc-blob.wire.js";
export { invokeRpcControlVerb, invokeRpcSocket, uploadBlob } from "./rpc-client.wire.js";
export { mapSurfaceFailure } from "./rpc-corr.wire.js";
export { resolveRemoteEndpoint, resolveRpcEndpoint } from "./rpc-endpoint.wire.js";
export type { RpcInvokeOptions } from "./rpc-error.core.js";
export type { RemoteClientContext, RpcTlsFlagOptions } from "./shell.types.js";
export { readStdinText, writePrimaryFrame } from "./stdio.wire.js";
