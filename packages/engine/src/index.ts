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
} from "./engine-platform.wire";
export {
  assertEnvMatch,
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
  readInstanceConfig,
  reconcileCellIndexes,
  repairQuarantinedCell,
} from "./store.wire";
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
} from "./sqlite-meta.wire";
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
} from "./sqlite-permits.wire";
export {
  readAttentionSnapshot,
  readCommittedCellJournalRows,
  readCommittedTransitionCounts,
  readJournalByCorrScoped,
  readJournalTurnById,
  readLastJournalRow,
  readPrometheusDbCounts,
  readSessionJournalRows,
} from "./sqlite-journal.wire";
export {
  executeReadonlyViewQuery,
  readCellSummaries,
  readCellSummaryByType,
  readResourceAmbiguousCount,
} from "./sqlite-views.wire";
export { claimPendingScenarioOutbox, settleScenarioOutboxItem } from "./sqlite-outbox.wire";
export { markIoOutboxResult } from "./sqlite-outbox.wire";
export { classifyIoResponse } from "./io.wire";
export {
  checkpointSqliteTruncate,
  deleteArchivedJournalRows,
  readColdJournalRows,
  readDbInstanceId,
  restoreSnapshotFile,
  vacuumBackup,
} from "./sqlite-backup.wire";
export { admitSignal } from "./admission.wire";
export {
  cancelSignal,
  reclaimExpiredLeases,
  replayDlqSignal,
  runDispatchTick,
  waitCorrSettled,
} from "./dispatch.wire";
export { executeIoOutboxItem, reconcileAmbiguousIo, runIoOutboxTick, validateResourceSimMocks } from "./io.wire";
export { simulateTurn } from "./dry-run.wire";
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
} from "./permit.wire";
export { reloadVaultCache, resolveVaultSecrets, writeVaultSecret } from "./vault.wire";
export { handleWebhookIngress, renderPrometheusMetrics, startWebhookServer } from "./webhook.wire";
export {
  claimMirrorOnBoot,
  flushMirrorCheckpoint,
  initMirrorSeed,
  pushRestoredMirrorSnapshot,
  refreshMirrorHeartbeat,
  shipWalChunks,
} from "./mirror.wire";
export { s3DeleteObject, s3GetObject, s3ListKeys, s3PutObject } from "./s3.wire";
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
} from "./data-lifecycle.wire";
export { buildViewDefinition, executeViewQuery } from "./view.wire";
export {
  cellWorkerPath,
  runColdCellWorker,
  runColdUpcastWorker,
  upcastFixtureInput,
} from "./worker.wire";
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
} from "./driver.types";
export type {
  EgressFetchRequest,
  EngineRegistry,
  FaultInfo,
  HttpTransportResponse,
  S3GetObjectResult,
} from "./engine-registry.types";
export type { DbSession } from "./sqlite-row.types";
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
} from "./store.types";
