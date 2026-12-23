export { decodeBase64, decodeBase64Text, encodeBase64, hmacSha256Hex, sha256Bytes, sha256Hex } from "@capcli/runtime";
export { deriveWebhookDedupKey } from "./webhook.wire.js";
export { renderPrometheusMetrics } from "./sqlite-metrics.wire.js";
export { extractWebhookFields, formatWebhookTarget } from "./webhook.core.js";
export { fetchWithHardenedRedirects } from "./http-egress.wire.js";
export {
  fileExists,
  readConfinedBytes,
  readFileBytes,
  readOptionalTextFile as readOptionalFileText,
  unlinkFile,
  writeConfinedFile,
  writeAtomicBytes as writeFileAtomic,
} from "@capcli/runtime";
export { newTraceId, nowMs, sleepMs, stderrLog } from "@capcli/runtime";
export { parseRegistryJson } from "./registry.core.js";
export { readCappedStream } from "@capcli/runtime";
export { withEngineDb } from "./sqlite-pool.adapter.js";
export {
  assertEnvMatch,
  assertWorkspaceSystemManifest,
  readInstanceConfig,
  readInstanceFileConfig,
  syncInstanceConfigForStore,
  syncInstanceConfigFromFile,
  syncVaultBackendFromInstanceFile,
} from "./instance-sync.wire.js";
export {
  initRuntimeMeta,
  readActiveBundle,
  readActiveRegistry,
  readActiveRegistryJson,
  readActiveState,
} from "./store.wire.js";
export { commitCutoverFullAtomic } from "./sqlite-cutover.wire.js";
export { repairQuarantinedCell } from "./sqlite-cells.wire.js";
export { compressBundleCells } from "./bundle-archive.adapter.js";
export { detectStoreIsolation } from "./isolation.adapter.js";
export { disableWalAutocheckpoint } from "./sqlite-pool.adapter.js";
export { hydrateBundleArtifacts } from "./store-bundle.wire.js";
export { openEngineStore } from "./store-boot.wire.js";
export { reconcileCellIndexes } from "./sqlite-schema.wire.js";
export { assertRuntimeMetaSeeded, readAppliedBundle, readRuntimeMeta, setCutoverLocked } from "./sqlite-runtime-meta.wire.js";
export { expireStaleSignals, readPendingUpcastCells, readPendingUpcastSignals } from "./sqlite-cutover.wire.js";
export { countAffectedCells, countLiveCellsByType, readActiveCells, readCellJsonState } from "./sqlite-cells.wire.js";
export { execSqliteDdl } from "./sqlite-schema.wire.js";
export {
  countPendingAppliesForRoot,
  insertPendingApply,
  listPendingAppliesRows,
  updatePendingApplyStatus,
} from "./sqlite-applies.wire.js";
export { penalizePermit, recordDenialAndCount } from "./sqlite-denials.wire.js";
export {
  cancelSignal,
  readLeasedTurnCount,
  readSignalsByCorrScoped,
  reclaimDeadEpochLeases,
  reclaimExpiredLeases,
  replayDlqSignal,
} from "./sqlite-signals.wire.js";
export {
  readCommittedCellJournalRows,
  readCommittedTransitionCounts,
  readJournalByCorrScoped,
  readJournalTurnById,
  readLastJournalRow,
  readSessionJournalRows,
} from "./sqlite-journal.wire.js";
export { readAttentionSnapshot, readPrometheusDbCounts } from "./sqlite-metrics.wire.js";
export { executeReadonlyViewQuery } from "./sqlite-views.wire.js";
export { readCellSummaries, readCellSummaryByType, readResourceAmbiguousCount } from "./sqlite-metrics.wire.js";
export { claimPendingScenarioOutbox, settleScenarioOutboxItem } from "./sqlite-outbox.wire.js";
export { markIoOutboxResult } from "./sqlite-outbox.wire.js";
export { classifyIoResponse } from "./io.wire.js";
export {
  checkpointSqliteTruncate,
  readDbInstanceId,
} from "./sqlite-file.adapter.js";
export { restoreSnapshotFile, vacuumBackup } from "./sqlite-backup.wire.js";
export { runLifecycleSweep } from "./journal-archive.wire.js";
export { deleteArchivedJournalRows, readColdJournalRows } from "./sqlite-journal.wire.js";
export { admitSignal } from "./dispatch-admit.wire.js";
export { waitCorrSettled } from "./wait.wire.js";
export { runDispatchTick } from "./dispatch.wire.js";
export { simulateTurn } from "./dispatch-exec.wire.js";
export { executeIoOutboxItem, reconcileAmbiguousIo, runIoOutboxTick, validateResourceSimMocks } from "./io.wire.js";
export {
  assertAgentIntent,
  authenticatePermit,
  findApprovalGate,
  grantPermit,
  grantPermitFromGrantor,
  revokePermit,
} from "./permit.wire.js";
export { matchPermitRightCore as authorizeRight, narrowScopeKey } from "./permit.core.js";
export { inspectPermitRow as inspectPermit, listPermitsRows as listPermits } from "./sqlite-permits.wire.js";
export { resolveVaultSecrets, resolveVaultSecretsWithSources, writeVaultSecret } from "./vault.wire.js";
export type { ResolvedVaultSecrets, VaultSecretSource } from "./driver.types.js";
export {
  assertVaultBackendReady,
  ensureVaultKeyFile,
  reloadVaultCache,
  reloadVaultCacheDetailed,
  rotateAllVaultSecrets,
  rotateVaultSecrets,
} from "./vault.wire.js";
export type { ReloadVaultResult } from "./vault.wire.js";
export { handleWebhookIngress, startWebhookServer } from "./webhook.wire.js";
export {
  claimMirrorOnBoot,
  flushMirrorCheckpoint,
  initMirrorSeed,
  pushRestoredMirrorSnapshot,
  refreshMirrorHeartbeat,
  shipWalChunks,
} from "./mirror.wire.js";
export { s3DeleteObject, s3GetObject, s3ListKeys, s3PutObject } from "./s3.wire.js";
export { assertNoVaultLeak } from "./secret-leak.core.js";
export { synthesizePii } from "./pii-synth.core.js";
export { attachBlobRefRow as attachBlobRef, detachBlobRefsRow as detachBlobRefs } from "./sqlite-blobs.wire.js";
export { getBlob, putBlob } from "./blob-store.wire.js";
export { createBackupSnapshot, restoreFromSnapshot } from "./backup-snapshot.wire.js";
export { redactSecrets } from "./secret-leak.core.js";
export { buildViewDefinition, executeViewQuery, viewSqlIsRootOnly } from "./view.wire.js";
export {
  deriveEd25519PublicKeySync,
  generateEd25519KeyPairSync,
  normalizeEd25519PublicKeySync,
  signEd25519Sync,
  verifyEd25519Sync,
} from "@capcli/runtime";
export { assertRuntimeEnvConfig, resolveWorkerSandboxModeAdapter } from "./runtime.adapter.js";
export { probeWorkerSandboxAdapter } from "./isolation.adapter.js";
export { cellWorkerPath, runColdCellWorker, runColdUpcastWorker, upcastFixtureInput } from "./worker.wire.js";
export type {
  BootPragmaSnapshot,
  ClaimedPrefetchRequest,
  ClaimedTurnContext,
  IoOutboxQuotaRecord,
  PendingCellUpcastRow,
  PendingSignalUpcastRow,
  RawAdmissionRows,
  RawTurnRows,
  ScopedBlobRecord,
  TurnCellWritePlan,
  TurnCommitPlan,
  TurnFaultPlan,
} from "./driver.types.js";
export type {
  EgressFetchRequest,
  EngineRegistry,
  FaultInfo,
  HttpTransportResponse,
  S3GetObjectResult,
} from "./driver.types.js";
export type { DbSession } from "./driver.types.js";
export type { CorrSignalRow } from "./sqlite-signals.wire.js";
export type {
  BlobRefRow,
  CellRow,
  IoOutboxInsert,
  IoOutboxRow,
  JournalInsert,
  JournalRow,
  PermitRow,
  SignalInsert,
  SignalRow,
} from "./store.types.js";
export type { VaultOptions } from "./driver.types.js";
export type { UpcastFixtureInput, WorkerRunOptions } from "./worker.wire.js";
export { clearHeartbeat, touchHeartbeat } from "./sqlite-schema.wire.js";
export {
  assertBundleManifestMatchesCore,
  assertUnsignedBundleAllowedCore,
  buildBundleManifestCore,
  bundleManifestJcsCore,
  encodeBundleSigFileCore,
  signBundleFilesCore,
  verifyBundleFilesCore,
} from "./bundle-manifest.core.js";
export { parseBundleSigFileCore } from "./bundle-manifest-parse.core.js";
export type { BundleFilesInput, BundleManifestFile, BundleManifestV2, BundleSigFile, BundleTrustDeps } from "./bundle-manifest.types.js";
export { reqSqlBlob, reqSqlNum, reqSqlStr } from "./sqlite-row.core.js";
