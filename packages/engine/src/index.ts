export {
  decodeBase64,
  decodeBase64Text,
  deriveWebhookDedupKey,
  encodeBase64,
  encodeBase64Bytes,
  extractWebhookFields,
  fetchWithHardenedRedirects,
  fileExists,
  formatWebhookTarget,
  hmacSha256Hex,
  newUuid,
  nowMs,
  parseRegistryJson,
  readCappedStream,
  readConfinedBytes,
  readFileBytes,
  readOptionalFileText,
  sha256Bytes,
  sha256Hex,
  sleepMs,
  stderrLog,
  unlinkFile,
  walkSafeDir,
  withEngineDb,
  writeConfinedFile,
  writeFileAtomic,
} from "./engine-platform.wire.js";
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
  commitCutoverFullAtomic,
  compressBundleCells,
  detectStoreIsolation,
  disableWalAutocheckpoint,
  hydrateBundleArtifacts,
  initRuntimeMeta,
  openEngineStore,
  readActiveBundle,
  readActiveRegistry,
  readActiveRegistryJson,
  readActiveState,
  reconcileCellIndexes,
  repairQuarantinedCell,
} from "./store.wire.js";
export {
  assertRuntimeMetaSeeded,
  execSqliteDdl,
  expireStaleSignals,
  readActiveCells,
  readAppliedBundle,
  readCellJsonState,
  readPendingUpcastCells,
  readPendingUpcastSignals,
  readRuntimeMeta,
  setCutoverLocked,
} from "./sqlite-meta.wire.js";
export {
  countAffectedCells,
  countLiveCellsByType,
  countPendingAppliesForRoot,
  insertPendingApply,
  listPendingAppliesRows,
  penalizePermit,
  readLeasedTurnCount,
  recordDenialAndCount,
  updatePendingApplyStatus,
} from "./sqlite-permits.wire.js";
export {
  readAttentionSnapshot,
  readCommittedCellJournalRows,
  readCommittedTransitionCounts,
  readJournalByCorrScoped,
  readSignalsByCorrScoped,
  readJournalTurnById,
  readLastJournalRow,
  readPrometheusDbCounts,
  readSessionJournalRows,
} from "./sqlite-journal.wire.js";
export {
  executeReadonlyViewQuery,
  readCellSummaries,
  readCellSummaryByType,
  readResourceAmbiguousCount,
} from "./sqlite-views.wire.js";
export { claimPendingScenarioOutbox, settleScenarioOutboxItem } from "./sqlite-outbox.wire.js";
export { markIoOutboxResult } from "./sqlite-outbox.wire.js";
export { classifyIoResponse } from "./io.wire.js";
export {
  checkpointSqliteTruncate,
  deleteArchivedJournalRows,
  readColdJournalRows,
  readDbInstanceId,
  restoreSnapshotFile,
  vacuumBackup,
} from "./sqlite-backup.wire.js";
export { admitSignal } from "./admission.wire.js";
export {
  cancelSignal,
  reclaimDeadEpochLeases,
  reclaimExpiredLeases,
  replayDlqSignal,
  runDispatchTick,
  waitCorrSettled,
} from "./dispatch.wire.js";
export { executeIoOutboxItem, reconcileAmbiguousIo, runIoOutboxTick, validateResourceSimMocks } from "./io.wire.js";
export { simulateTurn } from "./dry-run.wire.js";
export {
  assertAgentIntent,
  authenticatePermit,
  authorizeRight,
  findApprovalGate,
  grantPermit,
  grantPermitFromGrantor,
  inspectPermit,
  listPermits,
  narrowScopeKey,
  revokePermit,
} from "./permit.wire.js";
export { resolveVaultSecrets, resolveVaultSecretsWithSources, writeVaultSecret } from "./vault.wire.js";
export type { ResolvedVaultSecrets, VaultSecretSource } from "./vault.wire.js";
export {
  assertVaultBackendReady,
  ensureVaultKeyFile,
  reloadVaultCache,
  reloadVaultCacheDetailed,
  rotateAllVaultSecrets,
  rotateVaultSecrets,
} from "./vault-rotation.wire.js";
export type { ReloadVaultResult } from "./vault-rotation.wire.js";
export { handleWebhookIngress, renderPrometheusMetrics, startWebhookServer } from "./webhook.wire.js";
export {
  claimMirrorOnBoot,
  flushMirrorCheckpoint,
  initMirrorSeed,
  pushRestoredMirrorSnapshot,
  refreshMirrorHeartbeat,
  shipWalChunks,
} from "./mirror.wire.js";
export { s3DeleteObject, s3GetObject, s3ListKeys, s3PutObject } from "./s3.wire.js";
export {
  assertNoVaultLeak,
  attachBlobRef,
  createBackupSnapshot,
  detachBlobRefs,
  getBlob,
  putBlob,
  redactSecrets,
  restoreFromSnapshot,
  runLifecycleSweep,
  synthesizePii,
} from "./data-lifecycle.wire.js";
export {
  buildViewDefinition,
  deriveEd25519PublicKeySync,
  executeViewQuery,
  generateEd25519KeyPairSync,
  normalizeEd25519PublicKeySync,
  signEd25519Sync,
  verifyEd25519Sync,
  viewSqlIsRootOnly,
} from "./view.wire.js";
export {
  assertRuntimeEnvConfig,
  cellWorkerPath,
  runColdCellWorker,
  runColdUpcastWorker,
  upcastFixtureInput,
} from "./worker.wire.js";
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
} from "./engine-registry.types.js";
export type { DbSession } from "./sqlite-row.types.js";
export type { CorrSignalRow } from "./sqlite-journal.wire.js";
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
export type { VaultOptions } from "./vault.wire.js";
export type { WorkerRunOptions } from "./worker.wire.js";
export { touchHeartbeat } from "./sqlite-schema.wire.js";
