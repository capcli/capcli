export { buildPagedHelpResult, buildParsedCommandFromTransport, parseTransportInvocationCore } from "./dispatch.wire.js";
export { buildSyncDbConfig, decodeTransportInput, enforceHeadlessBudget } from "./sync.core.js";
export { SKILL_MD_CARD, checkSkillDriftCore, renderSkillMd } from "./skill.wire.js";
export { runExternalQueryCycle } from "./external-query.wire.js";
export { projectServersCore } from "./caps-projection.core.js";
export { readServerProjections } from "./registry-projection.wire.js";
export { readSkillMdFile, syncSkillMd } from "./skill.wire.js";
export { materializeEmbeddedSdk, materializeWorktreeSdk } from "./materialize.wire.js";
export { resolveWorkspaceMirror } from "./mirror-sync.wire.js";
export { readWorkspaceBlobPolicy, uploadWorkspaceBlob, writeBundleExportFiles } from "./archive.wire.js";
export { runUpDaemon } from "./daemon-boot.wire.js";
export { loadRuntimeSnapshot, loadRuntimeSnapshotFromStateDir, renderReadonlySvcMetrics } from "./daemon-runtime.wire.js";
export { handleDaemonControlVerb } from "./daemon-control.wire.js";
export { isFatalMirrorFailure } from "./mirror-controller.wire.js";
export { buildTransportDeps, invokeCapcliTransportWithFiles, withLocalTransportApp } from "./transport.wire.js";
export { executeTransportCommand } from "./dispatch.wire.js";
export type {
  CapcliTransportDeps,
  CachedBaselineRecord,
  SurfaceSyncDbConfig,
  SyncDbHandle,
  SyncRebuildOutcome,
  SyncSession,
} from "./transport.types.js";
export {
  assertInspectFlagApplicabilityCore,
  assertKnownSlice,
  assertSyncFlagsAllowedCore,
  normalizeTurnsLimitCore,
  resolveMirrorUriCore,
} from "./surface-policy.core.js";
export { toJcsObjectCore } from "./jcs-payload.core.js";
export { readExportedBundleDir, readLatestBundleSha } from "./bundle.wire.js";
export {
  createDaemonRpcLineHandler,
  resolveDaemonBindSocket,
  startDaemonRpcHttpListener,
  startDaemonRpcListener,
  trustedUidFromPeer,
} from "./rpc-server.wire.js";
export type {
  CellCoverageSummary,
  CoveragePermitInput,
  DerivedRemedy,
  InspectPermitResult,
  InspectTargetResolution,
} from "./projection.types.js";
export { projectAttentionSnapshot, renderPrometheusMetrics } from "./metrics.core.js";
export { classifySyncError, mapViewSigCode } from "./sync.core.js";
export { computeSnapshotSha } from "./caps-projection.core.js";
export { receiptOutResult } from "./transport.wire.js";
export { hydrateBundleDir, listPendingAppliesForSurface, readAttentionForSurface } from "./store.wire.js";
export { buildApplyVerbResult, runApplyVerb } from "./surface-apply.wire.js";
export { runVerifyVerb } from "./surface-verify.wire.js";
export type {
  DaemonHandle,
  DaemonStartOptions,
  LocalSurfaceContext,
  RuntimeSnapshot,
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

export { runStatusVerb } from "./status-verb.wire.js";
export { runInitVerb } from "./init.wire.js";
export { runUpCommand } from "./up-command.wire.js";
export {
  renderInstanceConfig,
  renderModuleTsconfig,
  renderRootConfig,
  renderScaffoldFromCorr,
  renderScaffoldTarget,
  renderWorkspaceManifest,
  renderWorktreeTsconfig,
} from "./scaffold.core.js";
