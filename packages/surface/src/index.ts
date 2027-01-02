export { buildParsedCommandFromTransport, parseTransportInvocationCore } from "./dispatch.wire.js";
export { buildSyncDbConfig, decodeTransportInput, enforceHeadlessBudget } from "./sync.core.js";
export { SKILL_MD_CARD, checkSkillDriftCore, renderSkillMd } from "./assets.wire.js";
export { runExternalQueryCycle } from "./sync-cycles.wire.js";
export { projectServersCore } from "./projection.core.js";
export { readServerProjections } from "./projection.wire.js";
export { readSkillMdFile, syncSkillMd } from "./assets.wire.js";
export { materializeEmbeddedSdk, materializeWorktreeSdk } from "./assets.wire.js";
export { resolveWorkspaceMirror } from "./daemon-runtime.wire.js";
export {
  readExportedBundleDir,
  readLatestBundleSha,
  readWorkspaceBlobPolicy,
  uploadWorkspaceBlob,
  writeBundleExportFiles,
} from "./data.wire.js";
export { runUpDaemon } from "./daemon.wire.js";
export { handleDaemonControlVerb } from "./daemon-control.wire.js";
export { isFatalMirrorFailure } from "./daemon-runtime.wire.js";
export { buildTransportDeps, invokeCapcliTransportWithFiles, withLocalTransportApp } from "./transport.wire.js";
export { executeTransportCommand } from "./dispatch.wire.js";
export type {
  CapcliTransportDeps,
  CachedBaselineRecord,
  SurfaceSyncDbConfig,
  SyncDbHandle,
  SyncRebuildOutcome,
  SyncSession,
} from "./surface.types.js";
export {
  assertInspectFlagApplicabilityCore,
  assertKnownSlice,
  assertSyncFlagsAllowedCore,
  normalizeTurnsLimitCore,
  resolveMirrorUriCore,
} from "./policy.core.js";
export { toJcsObjectCore } from "./policy.core.js";
export {
  createDaemonRpcLineHandler,
  resolveDaemonBindSocket,
  startDaemonRpcHttpListener,
  startDaemonRpcListener,
  trustedUidFromPeer,
} from "./rpc.wire.js";
export type {
  CellCoverageSummary,
  CoveragePermitInput,
  DerivedRemedy,
  InspectPermitResult,
  InspectTargetResolution,
} from "./surface.types.js";
export { projectAttentionSnapshot } from "./projection.core.js";
export { classifySyncError, mapViewSigCode } from "./sync.core.js";
export { computeSnapshotSha } from "./projection.core.js";
export { receiptOutResult } from "./transport.wire.js";
export { listPendingAppliesForSurface, readAttentionForSurface } from "./rpc.wire.js";
export { buildApplyVerbResult, runApplyVerb } from "./bundle.wire.js";
export { runVerifyVerb } from "./bundle.wire.js";
export type {
  DaemonHandle,
  DaemonStartOptions,
  LocalSurfaceContext,
  RemoteControlRpc,
  RpcLineHandler,
  RpcServerHandle,
  SurfaceContext,
  SurfaceTextRenderer,
  UpBindPlan,
  UpCommandEmit,
} from "./surface.types.js";
export { buildSyncCryptoProvider, openSyncCacheDb } from "./sync-cache.wire.js";
export { assertOfflineDispatchAllowed, dispatchControlVerb, dispatchVerb } from "./dispatch.wire.js";
export type { VerbResult } from "@capcli/protocol";

export { runStatusVerb } from "./projection.wire.js";
export { runInitVerb } from "./init.wire.js";
export { runUpCommand } from "./daemon-control.wire.js";
export {
  renderInstanceConfig,
  renderModuleTsconfig,
  renderRootConfig,
  renderScaffoldFromCorr,
  renderScaffoldTarget,
  renderWorkspaceManifest,
  renderWorktreeTsconfig,
} from "./init-template.wire.js";
