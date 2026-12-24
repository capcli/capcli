export { normalizeBindAddr, normalizeRpcAddr } from "./addr.core.js";
export { binEnv, binIsTty } from "./bin-io.adapter.js";
export { type BinSpec, runBinMain, startBin, startRemoteBin } from "./bin-main.wire.js";
export { serveDyffrCli } from "./cli-serve.wire.js";
export { type ControlEmitSpec, emitControlResult } from "./control-emit.wire.js";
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
export { type ShellMainSpec, resolveShellHeaders, runMcpWithApp, runShellMain, wireString } from "./main-shell.wire.js";
export { type McpHttpServeOptions, serveMcpHttp } from "./mcp-http.wire.js";
export { serveMcp } from "./mcp-stdio.wire.js";
export type { McpHttpAddr, McpHttpOptions, McpHttpServerHandle, ServeMcpOptions } from "./mcp.types.js";
export { runRemoteMain } from "./remote-main.wire.js";
export { mapSurfaceFailure } from "./rpc-corr.wire.js";
export { resolveRemoteEndpoint, resolveRpcEndpoint } from "./rpc-endpoint.wire.js";
export { createRemoteTransportApp, invokeRpcControlVerb, invokeRpcSocket } from "./rpc-transport.wire.js";
export type { RemoteClientContext, RpcTlsFlagOptions } from "./shell.types.js";
export { readStdinLines, readStdinText, writePrimaryFrame } from "./stdio.adapter.js";
