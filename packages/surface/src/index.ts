export {
  collectWorktreeArchive,
  decodeBase64,
  decodeTransportArchive,
  encodeBase64,
  encodeTransportArchive,
  readWorkspaceBlobPolicy,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
  uploadWorkspaceBlob,
  writeBundleExportFiles,
  writeClientOutputFile,
} from "./archive.wire";
export { createMirrorLock, loadDaemonRuntime, runUpDaemon } from "./daemon-boot.wire";
export { handleDaemonControlVerb } from "./daemon-control.wire";
export { isFatalMirrorFailure } from "./daemon-loop.wire";
export type { MirrorLock, WebhookEntry } from "./daemon-boot.wire";
export {
  TRANSPORT_CAPABILITIES,
  buildSyncDbConfig,
  buildTransportDeps,
  createCapcliTransportApp,
  invokeCapcliTransportWithFiles,
  mapSurfaceFailure,
} from "./dyffr.wire";
export { executeTransportCommand } from "./dyffr-dispatch.wire";
export type { CapcliTransportDeps, CachedBaselineRecord, SurfaceSyncDbConfig, SyncDbHandle } from "./dyffr.types";
export {
  buildDivergenceConflictCore,
  buildTransportOkResultCore,
  classifyErrorInstanceCore,
  mapTransportFailureCore,
  mapViewSigCodeCore,
} from "./error-map.core";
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
  resolveWorkspaceMirrorCore,
} from "./surface-policy.core";
export { pickJsonFieldCore, toJcsObjectCore } from "./jcs-payload.core";
export {
  assertJcsObjectCore,
  buildSyncDbConfigCore,
  decodeTransportInputCore,
  enforceHeadlessBudgetCore,
  hasRequestedOutFileCore,
  resolveStateDirCore,
} from "./sync-options.core";
export { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
export {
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
} from "./fs.adapter";
export {
  newTraceIdAdapter,
  nowMsCliAdapter,
  readEnvMapAdapter,
  readEnvVarAdapter,
  readHostUidAdapter,
  registerShutdownHookAdapter,
} from "./runtime.adapter";
export {
  buildWireTransportEnvelope,
  createDaemonRpcLineHandler,
  decodeTransportResult,
  resolveDaemonBindSocket,
  startDaemonRpcHttpListener,
  startDaemonRpcListener,
  stripUndefinedArgs,
} from "./rpc-server.wire";
export type { RpcRemoteResult } from "./rpc-server.wire";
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
  InspectCellTurnsResult,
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
export { generateSkillMd, runApplyVerb, runVerifyVerb, verifySurfaceConformance } from "./surface-verify.wire";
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
export { buildSyncCryptoProvider, openSyncCacheDb } from "./sync-cache.wire";
export { dispatchControlVerb } from "./verbs.wire";
export { executeWorkspaceView, runStatusVerb } from "./views.wire";
