export { buildParsedCommandFromTransport } from "./transport-options.core.js";
export { buildSyncDbConfig, decodeTransportInput, enforceHeadlessBudget } from "./sync-options.core.js";
export { SKILL_MD_CARD, checkSkillDriftCore, renderSkillMd } from "./skill.core.js";
export { runExternalQueryCycle } from "./external-query.wire.js";
export { projectServersCore } from "./caps-projection.core.js";
export { readServerProjections } from "./registry-projection.wire.js";
export { readSkillMdFile, syncSkillMd } from "./skill.wire.js";
export { materializeEmbeddedSdk, materializeWorktreeSdk } from "./materialize.wire.js";
export { createMirrorLock, resolveWorkspaceMirror } from "./mirror-sync.wire.js";
export { readWorkspaceBlobPolicy, uploadWorkspaceBlob, writeBundleExportFiles } from "./archive.wire.js";
export { runUpDaemon } from "./daemon-boot.wire.js";
export { loadDaemonRuntime } from "./daemon-runtime.wire.js";
export { handleDaemonControlVerb } from "./daemon-control.wire.js";
export { isFatalMirrorFailure } from "./mirror-controller.wire.js";
export { buildTransportDeps, createCapcliTransportApp, invokeCapcliTransportWithFiles, withLocalTransportApp } from "./transport.wire.js";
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
export { classifySyncError, dyffrErrorShapeOf, isViewSigError, mapViewSigCode, type DyffrErrorShape } from "./sync-error.core.js";
export { buildHelpText, buildPagedHelpResult } from "./help-page.core.js";
export { computeSnapshotSha, receiptOutResult } from "./receipt.core.js";
export { hydrateBundleDir, listPendingAppliesForSurface, readAttentionForSurface } from "./store.wire.js";
export { runApplyVerb } from "./surface-apply.wire.js";
export { runVerifyVerb, verifySurfaceConformance } from "./surface-verify.wire.js";
export type {
  DaemonHandle,
  DaemonStartOptions,
  LocalSurfaceContext,
  MirrorLock,
  RemoteControlRpc,
  RemoteSurfaceContext,
  RpcLineHandler,
  RpcServerHandle,
  SurfaceContext,
  SurfaceTextRenderer,
  UpBindPlan,
  UpCommandEmit,
  WebhookEntry,
} from "./surface.types.js";
export { buildSyncCryptoProvider, openSyncCacheDb } from "./sync-cache.wire.js";
export { dispatchControlVerb } from "./dispatch-control.wire.js";
export type { VerbResult } from "@capcli/protocol";
export { executeWorkspaceView, type WorkspaceViewRequest } from "./view-exec.wire.js";
export { runStatusVerb } from "./status-verb.wire.js";
export { runInitVerb } from "./init.wire.js";
export { assertCliEnvReady, assertOfflineDispatchAllowed, dispatchVerb } from "./lifecycle.wire.js";
export { runUpCommand } from "./up-command.wire.js";
export {
  renderInstanceConfig,
  renderRootConfig,
  renderScaffoldFromCorr,
  renderScaffoldTarget,
  renderWorkspaceManifest,
  renderWorktreeTsconfig,
} from "./scaffold.core.js";

export { loadSvcRuntime, renderSvcMetrics, type SvcRuntime } from "./svc-runtime.wire.js";
