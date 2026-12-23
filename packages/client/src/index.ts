export { suggestionSuffix, didYouMean, universalFlagAllowed, acceptedFlagsForVerb } from "@capcli/protocol";
export { validateUpTls } from "@capcli/protocol";
export { encodeBase64Bytes } from "@capcli/protocol";

export { validateVerbArgs as validateShellArgs } from "@capcli/protocol";
export { normalizeRpcAddr, normalizeBindAddr } from "./addr.core.js";
export { assertMirrorUri } from "./addr.core.js";
export { buildCliHelpText } from "./help.core.js";
export { buildTransportCommands } from "./transport-commands.core.js";
export { isAgentHarnessEnv } from "./session-policy.core.js";
export { resolveEffectiveTty, resolveSessionId } from "./session-policy.core.js";
export { assertTokenCage } from "./token-cage.core.js";
export { resolveStateDir } from "@capcli/protocol";
export { assertJcsObject, hasRequestedOutFile } from "@capcli/protocol";
export { pickJsonField } from "@capcli/protocol";
export { TRANSPORT_CAPABILITIES } from "./transport-commands.core.js";

export { mapViewSigCode, classifyErrorInstance } from "./error-map.core.js";
export { buildDivergenceConflict } from "./error-map.core.js";
export { mapTransportFailure } from "./error-map.core.js";
export { buildTransportOkResult, mapWaitFailure } from "./error-map.core.js";
export { toRpcErrorLine } from "./error-map.core.js";

export { decodeTransportResult } from "./rpc-codec.core.js";
export { buildWireTransportEnvelope } from "./rpc-codec.core.js";
export { encodeTransportResult } from "./rpc-codec.core.js";

export { assertBlobMimeMatches } from "@capcli/protocol";
export { formatControlResult, formatCapsResult } from "./format.core.js";
export { formatInspectCell, formatInspectTurn } from "./format-inspect.core.js";
export { formatInspectSession, formatInspectCorr } from "./format-inspect.core.js";
export { formatInspectResource } from "./format-inspect.core.js";
export { formatDrift } from "./format.core.js";
export { formatDryRun, formatVerify } from "./format.core.js";
export { formatSurfaceResult } from "./format.core.js";

export { renderRootConfig, renderWorkspaceManifest } from "./scaffold.core.js";
export { renderWorktreeTsconfig } from "./scaffold.core.js";
export { renderScaffoldFromCorr } from "./scaffold.core.js";
export { renderScaffoldTarget, renderInstanceConfig } from "./scaffold.core.js";

export { extractCapcliShellArgs } from "./flags.core.js";
export { parseMcpHttpAddr } from "./flag-values.core.js";
export { rpcTlsOptionsFromWire } from "./flag-values.core.js";
export { rejectBannedFlags } from "@capcli/protocol";
export { scanOutputFormat } from "@capcli/protocol";
export { wantsVersion } from "@capcli/protocol";
export { parseMetaAction } from "@capcli/protocol";
export { collectWorktreeArchive } from "./archive.wire.js";
export { decodeTransportArchive } from "./archive.wire.js";
export { encodeTransportArchive } from "./archive.wire.js";
export { resolveBlobRefsAsync } from "./archive.wire.js";
export { resolveClientPayloadInput } from "./archive.wire.js";
export { readWorkspaceBlobSource } from "./archive.wire.js";

export { writeBinaryFile as writeClientOutputFile } from "@capcli/runtime";
export { fileExists } from "@capcli/runtime";
export { readOptionalTextFile } from "@capcli/runtime";

export { readPayloadFileSafe, readWorktreeBlobSafe } from "@capcli/runtime";
export { readFileBytes } from "@capcli/runtime";
export { writeBinaryFile } from "@capcli/runtime";
export { writeTextFile } from "@capcli/runtime";
export { writeAtomicBytes, writeSecretFile } from "@capcli/runtime";
export { resolveCanonicalPath, pathExists } from "@capcli/runtime";

export { createRemoteTransportApp } from "./rpc-client.wire.js";
export { invokeRpcControlVerb, invokeRpcSocket } from "./rpc-client.wire.js";

export { resolveRpcEndpoint, resolveRemoteEndpoint } from "./rpc-endpoint.wire.js";

export { decodeBase64, decodeBase64Text } from "@capcli/runtime";
export { encodeBase64 } from "@capcli/runtime";
export { sha256Bytes } from "@capcli/runtime";
export { sha256Hex } from "@capcli/runtime";

export { walkWorktreeEntries } from "@capcli/runtime";
export { relativizeWorkspacePath } from "@capcli/runtime";
export { probeUnixSocket } from "@capcli/runtime";
export { writeConfinedClientFile } from "@capcli/runtime";

export { newTraceId, readEnvVar } from "@capcli/runtime";
export { readEnvMap } from "@capcli/runtime";
export { readHostUid } from "@capcli/runtime";
export { registerShutdownHook } from "@capcli/runtime";

export { extractErrorInfo } from "./runtime.adapter.js";
export { nowMs, sleepMs } from "@capcli/runtime";

export { readCappedStream } from "@capcli/runtime";
export { stringWidth } from "@capcli/runtime";
export { writePrimaryFrame as writeStdoutFrame } from "./stdio.adapter.js";
export { writeStderrPayload } from "./stdio.adapter.js";
export { registerCliEntrypoint, readStdinText } from "./stdio.adapter.js";
export { resolveWorkspaceDir, resolvePath } from "@capcli/runtime";
export { listDir, removePath } from "@capcli/runtime";
export { relativePath } from "@capcli/runtime";
export { isPathInsideDir } from "@capcli/runtime";
export { readStdinLines } from "./stdio.adapter.js";

export { serveDyffrCli } from "./cli-serve.wire.js";
export { mapSurfaceFailure } from "./rpc-corr.wire.js";
export { resolveInlineJsonArg } from "./inline-json.wire.js";
export { bindBearerToFrame } from "./rpc-frame.core.js";
export { hostHeaderOk, strictBearerToken } from "@capcli/protocol";
export { timingSafeTokenEq } from "@capcli/runtime";
export { startRawHttpServer } from "@capcli/runtime";
export type { RawHttpRequest, RawHttpResponse, RawHttpServerHandle } from "@capcli/protocol";
export { type McpHttpServeOptions, serveMcpAdapter, serveMcpHttpAdapter } from "./mcp-stdio.wire.js";
export { runRemoteMain, runRemoteMcpServer } from "./remote-main.wire.js";
export type { ClientCaughtFailure as CaughtFailure, ClientVerbResult as VerbResult } from "./presentation.types.js";
export type { CapsCellEntry, CapsCoverage, CapsResourceEntry, CapsResult } from "@capcli/protocol";
export type { DriftEntry, FixtureDryRunResult, InspectCellResult, InspectCorrResult } from "@capcli/protocol";
export type { InspectCorrSignal, InspectHandleEntry, InspectResourceResult, InspectSessionResult } from "@capcli/protocol";
export type { InspectTurnResult, RegistryResourceEntry, RpcRemoteResult, SurfacePresentation } from "@capcli/protocol";
export type { VerifyPresentation } from "@capcli/protocol";
export type { ExtractedShellArgs, RemoteClientContext, RpcTlsFlagOptions } from "./shell.types.js";
export type { MetaAction } from "@capcli/protocol";
export type { McpHttpAddr, McpHttpOptions, McpHttpServerHandle, ServeMcpOptions } from "./mcp.types.js";
export { runBinMain, startBinAdapter, startRemoteBinAdapter } from "./bin-main.wire.js";
export { binEnv, binIsTty } from "./bin-io.adapter.js";
export type { BinSpec } from "./bin-main.wire.js";
export { emitControlResult, resolveShellHeaders, runMcpServer, runMcpWithApp, runShellMain, wireString } from "./main-shell.wire.js";
export type { ControlEmitSpec, ShellMainSpec } from "./main-shell.wire.js";
