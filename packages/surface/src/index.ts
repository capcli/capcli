export {
  collectWorktreeArchive,
  decodeBase64,
  decodeTransportArchive,
  encodeBase64,
  encodeTransportArchive,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
  writeBundleExportFiles,
  writeClientOutputFile,
} from "./archive.wire";
export { handleDaemonControlVerb, runDownDaemon, runUpDaemon } from "./daemon.wire";
export type { CapcliTransportDeps, CachedBaselineRecord, SurfaceSyncDbConfig, SyncDbHandle } from "./dyffr.types";
export {
  TRANSPORT_CAPABILITIES,
  buildSyncDbConfig,
  buildTransportDeps,
  createCapcliTransportApp,
  invokeCapcliTransportWithFiles,
  mapSurfaceFailure,
} from "./dyffr.wire";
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
  ObservedTransition,
  RegistryResourceEntry,
  VerifyPresentation,
} from "./projection.types";
export {
  type RpcRemoteResult,
  buildWireTransportEnvelope,
  createDaemonRpcLineHandler,
  decodeTransportResult,
  resolveDaemonBindSocket,
  startDaemonRpcHttpListener,
  startDaemonRpcListener,
  stripUndefinedArgs,
} from "./rpc-server.wire";
export {
  fileExists,
  materializeEmbeddedSdk,
  newTraceId,
  readEnvMap,
  readEnvVar,
  readFileBytes,
  readHostUid,
  readOptionalTextFile,
  readWorktreeBlobSafe,
  registerShutdownHook,
  writeTextFile,
} from "./surface-io.wire";
export {
  assertJcsObject,
  assertTokenCage,
  buildParsedCommandFromTransport,
  buildTransportCommands,
  isAgentHarnessEnv,
  pickJsonField,
  resolveEffectiveTty,
  resolveSessionId,
  resolveStateDir,
  resolveWorkspaceMirror,
} from "./surface-policy.wire";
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
