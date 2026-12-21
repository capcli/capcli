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
} from "./surface-exports.wire";
export {
  newTraceId,
  readEnvMap,
  readEnvVar,
  readHostUid,
  registerShutdownHook,
  resolveWorkspaceMirror,
} from "./runtime.wire";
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
} from "./archive.wire";
export {
  createMirrorLock,
  loadDaemonRuntime,
  runUpDaemon,
} from "./daemon-boot.wire";
export { handleDaemonControlVerb } from "./daemon-control.wire";
export { isFatalMirrorFailure } from "./daemon-loop.wire";
export type {
  MirrorLock,
  WebhookEntry,
} from "./daemon-boot.wire";
export {
  buildTransportDeps,
  createCapcliTransportApp,
  invokeCapcliTransportWithFiles,
  mapSurfaceFailure,
} from "./dyffr.wire";
export { executeTransportCommand } from "./dyffr-dispatch.wire";
export type {
  CapcliTransportDeps,
  CachedBaselineRecord,
  SurfaceSyncDbConfig,
  SyncDbHandle,
} from "./dyffr.types";
export {
  buildDivergenceConflictCore,
  buildTransportOkResultCore,
  classifyErrorInstanceCore,
  mapTransportFailureCore,
  mapViewSigCodeCore,
} from "./core-exports.wire";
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
} from "./core-exports.wire";
export {
  pickJsonFieldCore,
  toJcsObjectCore,
} from "./core-exports.wire";
export {
  assertJcsObjectCore,
  buildSyncDbConfigCore,
  decodeTransportInputCore,
  enforceHeadlessBudgetCore,
  hasRequestedOutFileCore,
  resolveStateDirCore,
} from "./core-exports.wire";
export { buildParsedCommandFromTransportCore } from "./core-exports.wire";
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
} from "./adapter-exports.wire";
export {
  newTraceIdAdapter,
  nowMsCliAdapter,
  readEnvMapAdapter,
  readEnvVarAdapter,
  readHostUidAdapter,
  registerShutdownHookAdapter,
} from "./adapter-exports.wire";
export {
  createDaemonRpcLineHandler,
  resolveDaemonBindSocket,
  startDaemonRpcHttpListener,
  startDaemonRpcListener,
} from "./rpc-server.wire";
export type { RpcRemoteResult } from "./rpc-server.wire";
export {
  buildWireTransportEnvelopeCore,
  decodeTransportResultCore,
} from "./core-exports.wire";
export {
  acceptedFlagsForVerbCore,
  assertMirrorUriCore,
  buildCliHelpTextCore,
  normalizeBindAddrCore,
  normalizeRpcAddrCore,
  renderSkillMdCore,
  suggestionSuffixCore,
} from "./core-exports.wire";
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
} from "./projection.types";
export { runApplyVerb } from "./surface-apply.wire";
export {
  runVerifyVerb,
  verifySurfaceConformance,
} from "./surface-verify.wire";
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
} from "./surface.types";
export {
  buildSyncCryptoProvider,
  openSyncCacheDb,
} from "./sync-cache.wire";
export { dispatchControlVerb } from "./verbs.wire";
export {
  executeWorkspaceView,
  runStatusVerb,
} from "./views.wire";
