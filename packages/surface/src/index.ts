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
export { resolveWorkspaceMirror } from "./runtime.wire.js";
export {
  collectWorktreeArchive,
  decodeTransportArchive,
  resolveClientPayloadInput,
  readWorkspaceBlobPolicy,
  uploadWorkspaceBlob,
  writeBundleExportFiles,
} from "./archive.wire.js";
export { loadDaemonRuntime, runUpDaemon } from "./daemon-boot.wire.js";
export { createMirrorLock } from "./mirror-sync.wire.js";
export { handleDaemonControlVerb } from "./daemon-control.wire.js";
export { isFatalMirrorFailure } from "./mirror-controller.wire.js";
export type {
  MirrorLock,
  WebhookEntry,
} from "./daemon-boot.wire.js";
export { buildTransportDeps, createCapcliTransportApp, invokeCapcliTransportWithFiles } from "./dyffr.wire.js";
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
  encodeTransportResult,
  mapTransportFailure,
  mapWaitFailure,
  toRpcErrorLine,
} from "./transport-error.core.js";
export {
  assertInspectFlagApplicabilityCore,
  assertSyncFlagsAllowedCore,
  normalizeTurnsLimitCore,
  parseWithinDurationMsCore,
  resolveMirrorUriCore,
} from "./surface-policy.core.js";

export { toJcsObjectCore } from "./jcs-payload.core.js";

export { readExportedBundleDirAdapter, readLatestBundleDirAdapter } from "./fs-bundle.adapter.js";

export {
  createDaemonRpcLineHandler,
  resolveDaemonBindSocket,
  startDaemonRpcHttpListener,
  startDaemonRpcListener,
} from "./rpc-server.wire.js";
export type { RpcRemoteResult } from "./rpc-server.wire.js";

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
export type { CaughtFailure, VerbResult } from "@capcli/protocol";
export { runApplyVerb } from "./surface-apply.wire.js";
export {
  runVerifyVerb,
  verifySurfaceConformance,
} from "./surface-verify.wire.js";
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
export { isAgentHarnessEnv, resolveEffectiveTty, resolveSessionId } from "./session-policy.core.js";
export { assertTokenCage } from "./token-cage.core.js";
export { TRANSPORT_CAPABILITIES, buildTransportCommands } from "./transport-commands.core.js";

export { runInitVerb } from "./init.wire.js";
export { assertCliEnvReady, assertOfflineDispatchAllowed, dispatchVerb, runUpCommand } from "./lifecycle.wire.js";
export type { RemoteControlRpc, UpBindPlan, UpCommandEmit } from "./surface.types.js";
export { withLocalTransportApp } from "./dyffr.wire.js";
export {
  renderInstanceConfig,
  renderRootConfig,
  renderScaffoldFromCorr,
  renderScaffoldTarget,
  renderWorkspaceManifest,
  renderWorktreeTsconfig,
} from "./scaffold.core.js";
