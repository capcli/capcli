export {
  assertTokenCage,
  buildTransportCommands,
  isAgentHarnessEnv,
  resolveEffectiveTty,
  resolveSessionId,
  pickJsonField,
  assertJcsObject,
  hasRequestedOutFile,
  resolveStateDir,
  TRANSPORT_CAPABILITIES,
  buildWireTransportEnvelope,
  decodeTransportResult,
  mapTransportFailure,
  decodeBase64,
  encodeBase64Bytes,
  fileExists,
  readFileBytes,
  readOptionalTextFile,
  readWorktreeBlobSafe,
  writeTextFile,
  assertBlobMimeMatches,
  sha256Bytes,
} from "@capcli/client";
export { buildParsedCommandFromTransport } from "./dyffr-options.core.js";
export {
  buildSyncDbConfig,
  decodeTransportInput,
  enforceHeadlessBudget,
} from "./sync-options.core.js";
export { SKILL_MD_FILE, renderSkillMd } from "./skill.core.js";
export { syncSkillMd } from "./skill-sync.wire.js";
export {
  materializeEmbeddedSdk,
  materializeWorktreeSdk,
} from "./materialize.wire.js";
export { newTraceId, readEnvMap, readEnvVar, readHostUid, registerShutdownHook } from "@capcli/client";
export { resolveWorkspaceMirror } from "./runtime.wire.js";
export {
  collectWorktreeArchive,
  decodeTransportArchive,
  encodeTransportArchive,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
  writeClientOutputFile,
} from "@capcli/client";
export { readWorkspaceBlobPolicy, uploadWorkspaceBlob, writeBundleExportFiles } from "./archive.wire.js";
export {
  createMirrorLock,
  loadDaemonRuntime,
  runUpDaemon,
} from "./daemon-boot.wire.js";
export { handleDaemonControlVerb } from "./daemon-control.wire.js";
export { isFatalMirrorFailure } from "./mirror-controller.wire.js";
export type {
  MirrorLock,
  WebhookEntry,
} from "./daemon-boot.wire.js";
export { buildTransportDeps, createCapcliTransportApp, invokeCapcliTransportWithFiles } from "./dyffr.wire.js";
export { mapSurfaceFailure } from "@capcli/client";
export { executeTransportCommand } from "./dyffr-dispatch.wire.js";
export type {
  CapcliTransportDeps,
  CachedBaselineRecord,
  SurfaceSyncDbConfig,
  SyncDbHandle,
} from "./dyffr.types.js";
export {
  buildDivergenceConflict,
  buildTransportOkResult,
  classifyErrorInstance,
  mapViewSigCode,
} from "@capcli/client";
export {
  assertInspectFlagApplicabilityCore,
  assertSyncFlagsAllowedCore,
  normalizeTurnsLimitCore,
  parseWithinDurationMsCore,
  resolveMirrorUriCore,
} from "./surface-policy.core.js";

export { toJcsObjectCore } from "./jcs-payload.core.js";

export {
  readPayloadFileSafe,
  resolveCanonicalPath,
  walkWorktreeEntries,
  writeBinaryFile,
} from "@capcli/client";

export { readExportedBundleDirAdapter, readLatestBundleDirAdapter } from "./fs-bundle.adapter.js";

export {
  createDaemonRpcLineHandler,
  resolveDaemonBindSocket,
  startDaemonRpcHttpListener,
  startDaemonRpcListener,
} from "./rpc-server.wire.js";
export type { RpcRemoteResult } from "./rpc-server.wire.js";

export {
  acceptedFlagsForVerb,
  assertMirrorUri,
  buildCliHelpText,
  normalizeBindAddr,
  normalizeRpcAddr,
  suggestionSuffix,
} from "@capcli/client";

export type {
  CellCoverageSummary,
  CoveragePermitInput,
  DerivedRemedy,
  InspectPermitResult,
  InspectTargetResolution,
} from "./projection.types.js";
export type {
  CapsCellEntry,
  CapsCoverage,
  CapsResourceEntry,
  CapsResult,
  DriftEntry,
  FixtureDryRunResult,
  InspectCellResult,
  InspectCorrResult,
  InspectCorrSignal,
  InspectHandleEntry,
  InspectResourceResult,
  InspectSessionResult,
  InspectTurnResult,
  RegistryResourceEntry,
  SurfacePresentation,
  VerifyPresentation,
} from "@capcli/protocol";
export { runApplyVerb } from "./surface-apply.wire.js";
export {
  runVerifyVerb,
  verifySurfaceConformance,
} from "./surface-verify.wire.js";
export type { CaughtFailure, VerbResult } from "@capcli/client";
export type {
  DaemonHandle,
  DaemonStartOptions,
  ParsedCommand,
  RpcServerHandle,
  SurfaceContext,
  SurfaceTextRenderer,
  VerbCommandOptions,
} from "./surface.types.js";
export {
  buildSyncCryptoProvider,
  openSyncCacheDb,
} from "./sync-cache.wire.js";
export { dispatchControlVerb } from "./verbs.wire.js";
export { executeWorkspaceView } from "./view-exec.wire.js";
export type { WorkspaceViewRequest } from "./view-exec.wire.js";
export { runStatusVerb } from "./status-verb.wire.js";
export type { SyncRebuildOutcome } from "./dyffr.types.js";
