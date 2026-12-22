export {
  assertTokenCage,
  buildTransportCommands,
  isAgentHarnessEnv,
  resolveEffectiveTty,
  resolveSessionId,
  buildParsedCommandFromTransport,
  pickJsonField,
  assertJcsObject,
  buildSyncDbConfig,
  decodeTransportInput,
  enforceHeadlessBudget,
  hasRequestedOutFile,
  resolveStateDir,
  TRANSPORT_CAPABILITIES,
  buildWireTransportEnvelope,
  decodeTransportResult,
  mapTransportFailure,
  renderSkillMd,
  decodeBase64Surface,
  encodeBase64BytesSurface,
  fileExistsSurface,
  materializeEmbeddedSdk,
  materializeWorktreeSdkSurface,
  readFileBytesSurface,
  readOptionalTextFile,
  readWorktreeBlobSafe,
  writeTextFile,
  assertBlobMimeMatches,
  sha256BytesSurface,
} from "./surface-exports.wire.js";
export {
  newTraceId,
  readEnvMap,
  readEnvVar,
  readHostUid,
  registerShutdownHook,
  resolveWorkspaceMirror,
} from "./runtime.wire.js";
export {
  collectWorktreeArchive,
  decodeTransportArchive,
  encodeTransportArchive,
  readWorkspaceBlobPolicy,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
  uploadWorkspaceBlob,
  writeBundleExportFiles,
  writeClientOutputFile,
} from "./archive.wire.js";
export {
  createMirrorLock,
  loadDaemonRuntime,
  runUpDaemon,
} from "./daemon-boot.wire.js";
export { handleDaemonControlVerb } from "./daemon-control.wire.js";
export { isFatalMirrorFailure } from "./daemon-loop.wire.js";
export type {
  MirrorLock,
  WebhookEntry,
} from "./daemon-boot.wire.js";
export {
  buildTransportDeps,
  createCapcliTransportApp,
  invokeCapcliTransportWithFiles,
  mapSurfaceFailure,
} from "./dyffr.wire.js";
export { executeTransportCommand } from "./dyffr-dispatch.wire.js";
export type {
  CapcliTransportDeps,
  CachedBaselineRecord,
  SurfaceSyncDbConfig,
  SyncDbHandle,
} from "./dyffr.types.js";
export {
  buildDivergenceConflictCore,
  buildTransportOkResultCore,
  classifyErrorInstanceCore,
  mapTransportFailureCore,
  mapViewSigCodeCore,
} from "./adapter-exports.wire.js";
export {
  assertInspectFlagApplicabilityCore,
  assertSyncFlagsAllowedCore,
  assertTokenCageCore,
  buildTransportCommandsCore,
  isAgentHarnessEnvCore,
  normalizeTurnsLimitCore,
  parseWithinDurationMsCore,
  resolveEffectiveTtyCore,
  resolveMirrorUriCore,
  resolveSessionIdCore,
} from "./adapter-exports.wire.js";
export {
  pickJsonFieldCore,
  toJcsObjectCore,
} from "./adapter-exports.wire.js";
export {
  assertJcsObjectCore,
  buildSyncDbConfigCore,
  decodeTransportInputCore,
  enforceHeadlessBudgetCore,
  hasRequestedOutFileCore,
  resolveStateDirCore,
} from "./adapter-exports.wire.js";
export { buildParsedCommandFromTransportCore } from "./adapter-exports.wire.js";
export {
  decodeBase64,
  encodeBase64Bytes,
  fileExistsAdapter,
  materializeEmbeddedSdkAdapter,
  materializeWorktreeSdk,
  readExportedBundleDirAdapter,
  readLatestBundleDirAdapter,
  readOptionalTextFileAdapter,
  readPayloadFileSafeAdapter,
  readFileBytesAdapter,
  readWorktreeBlobSafeAdapter,
  resolveCanonicalPathAdapter,
  walkWorktreeEntriesAdapter,
  writeBinaryFileAdapter,
  writeTextFileAdapter,
} from "./adapter-exports.wire.js";
export {
  newTraceIdAdapter,
  nowMsCliAdapter,
  readEnvMapAdapter,
  readEnvVarAdapter,
  readHostUidAdapter,
  registerShutdownHookAdapter,
} from "./adapter-exports.wire.js";
export {
  createDaemonRpcLineHandler,
  resolveDaemonBindSocket,
  startDaemonRpcHttpListener,
  startDaemonRpcListener,
} from "./rpc-server.wire.js";
export type { RpcRemoteResult } from "./rpc-server.wire.js";
export {
  buildWireTransportEnvelopeCore,
  decodeTransportResultCore,
} from "./adapter-exports.wire.js";
export {
  acceptedFlagsForVerbCore,
  assertMirrorUriCore,
  buildCliHelpTextCore,
  normalizeBindAddrCore,
  normalizeRpcAddrCore,
  renderSkillMdCore,
  suggestionSuffixCore,
} from "./adapter-exports.wire.js";
export type {
  CapsCellEntry,
  CapsCoverage,
  CapsResourceEntry,
  CapsResult,
  CellCoverageSummary,
  CoveragePermitInput,
  DerivedRemedy,
  DriftEntry,
  FixtureDryRunResult,
  InspectCellResult,
  InspectCorrResult,
  InspectHandleEntry,
  InspectPermitResult,
  InspectResourceResult,
  InspectSessionResult,
  InspectTargetResolution,
  InspectTurnResult,
  RegistryResourceEntry,
  VerifyPresentation,
} from "./projection.types.js";
export { runApplyVerb } from "./surface-apply.wire.js";
export {
  runVerifyVerb,
  verifySurfaceConformance,
} from "./surface-verify.wire.js";
export type {
  CaughtFailure,
  DaemonHandle,
  DaemonStartOptions,
  ParsedCommand,
  RpcServerHandle,
  SurfaceContext,
  SurfacePresentation,
  SurfaceTextRenderer,
  VerbCommandOptions,
  VerbResult,
} from "./surface.types.js";
export {
  buildSyncCryptoProvider,
  openSyncCacheDb,
} from "./sync-cache.wire.js";
export { dispatchControlVerb } from "./verbs.wire.js";
export {
  executeWorkspaceView,
  runStatusVerb,
} from "./views.wire.js";
export type { SyncRebuildOutcome } from "./dyffr.types.js";
