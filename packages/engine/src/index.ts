export { decodeRegistryView, decodeResourceSpecCore } from "./registry.core.js";
export {
  disableWalAutocheckpoint,
  readInFlightTurnCount,
  subscribeStoreCommit,
  withReadonlyViewDb,
  withTableOwnerDb,
} from "./store-txn.wire.js";
export {
  assertEnvMatch,
  assertInstanceConfigNoDrift,
  assertWorkspaceSystemManifest,
  readInstanceFileConfig,
  syncInstanceConfigFromFile,
} from "./instance-sync.wire.js";
export { deriveStateDirFromDbPathCore, isLiveDbPathCore, liveDbLockPathCore } from "./store-policy.core.js";
export {
  initRuntimeMeta,
  latchMirrorFenceOnError,
  parseStagedRegistryJson,
  readActiveBundle,
  readActiveRegistry,
  readInstanceConfig,
  readStoreCommitSeq,
} from "./store.wire.js";
export { commitCutoverAtomic } from "./cutover.wire.js";

export { repairQuarantinedCell } from "./cell-repair.wire.js";
export { compressBundleCells, unpackBundleZst } from "./bundle-archive.wire.js";

export { hydrateBundleArtifacts } from "./store-bundle.wire.js";
export type { HydratedBundleVerifier } from "./store-bundle.wire.js";
export { openEngineStore } from "./store-boot.wire.js";
export {
  assertRuntimeMetaSeeded,
  clearHeartbeat,
  execSqliteDdl,
  readAppliedBundle,
  readRuntimeMeta,
  reconcileCellIndexes,
  recordVerifiedBundleSha,
  setCutoverLocked,
  touchHeartbeat,
} from "./store-meta.wire.js";
export { expireStaleSignals, readPendingUpcastCells, readPendingUpcastSignals } from "./cutover.wire.js";
export { countAffectedCells, countLiveCellsByType, readActiveCells, readCellJsonState, readSnapshotCells } from "./cell.wire.js";

export { penalizePermit, recordDenialAndCount } from "./permit-table.wire.js";
export { cancelSignal, readLeasedTurnCount, readSignalsByCorrScoped, replayDlqSignal } from "./signal-store.wire.js";
export { reclaimDeadEpochLeases, reclaimExpiredLeases } from "./dispatch-claim.wire.js";
export {
  deleteArchivedJournalRows,
  readColdJournalRows,
  readCommittedCellJournalRows,
  readCommittedTransitionCounts,
  readJournalByCorrScoped,
  readJournalTurnById,
  readLastJournalRow,
  readSessionJournalRows,
} from "./journal.wire.js";
export {
  readAmbiguousIoCountsByResource,
  readCellCountByType,
  readCellCounts,
  readEngineDbCounts,
  readEngineScopedCounts,
  readSafeRetireMetrics,
} from "./metrics-table.wire.js";

export { readEngineMetricsSnapshot } from "./metrics.wire.js";
export { claimPendingScenarioOutbox } from "./outbox.wire.js";
export { markIoOutboxResult, reconcileAmbiguousIoRow, settleScenarioOutboxItem } from "./turn-commit.wire.js";
export { checkpointSqliteTruncate, readDbInstanceId } from "./sqlite-file.wire.js";
export { createBackupSnapshot, restoreFromSnapshot, restoreSnapshotFile } from "./backup-snapshot.wire.js";
export { runLifecycleSweep } from "./journal-archive.wire.js";
export { admitSignal } from "./dispatch-admit.wire.js";
export type { AdmitSignalInternalOptions } from "./dispatch-admit.wire.js";
export { assertPrivateModuleTargetCore, moduleTopicOfCore, privateModuleDenialCore } from "./dispatch-admit.core.js";
export type { AdmissionContextInternalOptions, PrivateModuleTargetAuthInput } from "./dispatch-admit.core.js";
export { waitCorrSettled, waitForInFlightTurnsDrained } from "./wait.wire.js";
export { governanceSnapshotWorkerOpts, loadExecutionContext } from "./execution-context.wire.js";
export type { ExecutionContext } from "./execution-context.wire.js";
export { runDispatchTick } from "./dispatch.wire.js";
export { prepareTurnExecution, simulateTurn } from "./dispatch-exec.wire.js";

export {
  assertAgentIntent,
  authenticatePermit,
  findApprovalGateCandidates,
  grantPermit,
  grantPermitFromGrantor,
  revokePermit,
} from "./permit.wire.js";
export { matchPermitRightCore, narrowScopeKey } from "./permit.core.js";
export { inspectPermitRow, listPermitsRows } from "./permit-table.wire.js";
export { assertMirrorNotFenced, mirrorSyncEnabledForStore } from "./store-txn.wire.js";
export {
  assertMirrorFreshForWrite,
  claimMirrorOnBoot,
  flushMirrorCheckpoint,
  initMirrorSeed,
  pushRestoredMirrorSnapshot,
  refreshMirrorHeartbeat,
  shipMirrorForWrite,
  shipWalChunks,
  verifyMirrorHeadFreshness,
} from "./mirror.wire.js";
export { readS3CredentialsFromEnv, s3DeleteObject, s3GetObject, s3ListKeys, s3PutObject } from "./s3.wire.js";
export { redactSecrets, secretLeakConfidenceOfReasonCore } from "./schema-redact.core.js";
export { synthesizePii } from "./schema-redact.core.js";
export { attachBlobRefRow, detachBlobRefsRow } from "./blob.wire.js";
export { getBlob, putBlob } from "./blob.wire.js";
export { assertRuntimeEnvConfig, resolveWorkerSandboxMode } from "./env-policy.wire.js";
export { cellWorkerPath, runColdCellWorker, runColdUpcastWorker, upcastFixtureInput } from "./worker.wire.js";
export type { WorkerRunOptions } from "./worker.wire.js";
export {
  BUNDLE_SIG_FILENAME,
  assertBundleManifestMatchesCore,
  buildBundleManifestCore,
  buildBundleManifestFromFilesCore,
  parseBundleSigFileCore,
} from "./bundle-manifest.core.js";
export type { BundleFilesInput, BundleManifestFile, BundleManifestV2, BundleSigFile } from "./bundle-manifest.core.js";
export type {
  AdmittedSignalInput,
  DedupSignalInput,
  PreparedTurnContext,
  ApprovalGateCandidateFact,
  BootPragmaSnapshot,
  ClaimedBudgetContext,
  ClaimedCellContext,
  ClaimedFenceContext,
  ClaimedPermitContext,
  ClaimedPrefetchRequest,
  ClaimedRootContext,
  ClaimedRoutingContext,
  ClaimedSchemasContext,
  ClaimedTurnContext,
  FaultInfo,
  MirrorBinding,
  MirrorTarget,
  PendingCellUpcastRow,
  PendingSignalUpcastRow,
  RawAdmissionRows,
  RawTurnRows,
  S3Credentials,
  S3Deps,
  S3GetObjectResult,
  ScopedBlobRecord,
  TurnCellWritePlan,
  TurnCommitPlan,
  TurnFaultPlan,
  EngineExecDeps,
  SqlViewQueryInput,
  VaultScanFn,
} from "./driver.types.js";
export type {
  HttpTransportResponse,
  IoOutboxQuotaRecord,
  RegistryCellEntry,
  RegistryJson,
  ResolvedViewSpec,
  ResourceSpec,
  SecretLeakConfidence,
  ViewSpec,
} from "@capcli/protocol";
export type {
  CellCountRecord,
  CellRow,
  CorrSignalRecord,
  EngineCaches,
  EngineMetricsSnapshot,
  EngineScopedCounts,
  EngineStore,
  EngineTxn,
  IoOutboxInsert,
  IoOutboxRow,
  JournalInsert,
  JournalRow,
  ServerEntry,
  OpenEngineStoreOptions,
  PermitRow,
  SignalInsert,
  SignalRow,
  StoreSessionMode,
  StoreTableOwner,
  TransitionCountRecord,
} from "./store.types.js";

export { handleLogSnapshot, handleLogTail } from "./log.wire.js";
export {
  assertCursorLiveCore,
  bundleChangedEntryCore,
  cellSnapshotEntryCore,
  changefeedEntryCore,
  highWaterCore,
  isBundleChangedRowCore,
} from "./log.core.js";
export { createKernelBus } from "./bus-router.wire.js";
export { readBusToken, writeBusToken } from "./bus-token.wire.js";
export { assertSocketPathFitsCore, busSocketPath, busTokenPath, chanSocketPath } from "./bus.core.js";
export { resolveServerCmd } from "./server-bin.wire.js";
export {
  assertServerDataDirCore,
  envForServerKind,
  serverBinCmdCore,
  serverDataDirCore,
  spawnPolicyForServerKind,
} from "./server-launch.core.js";
export { startServerSupervisor } from "./server-launch.wire.js";
export type { ServerSupervisor } from "./server-launch.wire.js";
export type { EmbeddedServerHandler, IpcHandlerTable, KernelBusHandler, VaultIpcMethod } from "./bus.core.js";
export type { KernelBusOptions } from "./bus-router.wire.js";
export {
  assertBusRightCore,
  checkQueryResultCore,
  ipcParamsOfCore,
  normalizeRegisteredViewsCore,
  propagateMinCommitSeqCore,
  restartBackoffMsCore,
  rightsForServerKindCore,
} from "./bus.core.js";
export { authorizeOutbox, claimOutboxLeases, settleOutboxFromServer } from "./outbox-ops.wire.js";
export { claimPendingIoOutboxIds, readIoOutboxItem } from "./outbox.wire.js";
export { revokePermitRow } from "./permit.wire.js";
export { readWebhookPermit } from "./permit-table.wire.js";

export { readJournalTailRows, readMinRetainedCommitSeq } from "./journal.wire.js";
export type { JournalTailFilter } from "./journal.wire.js";
export { bumpMutationSeq } from "./store-txn.wire.js";
export { ENGINE_SCHEMA_VERSION } from "./store-schema.core.js";
export { assertPermitRowActiveCore, isKernelRightCore } from "./permit.core.js";
export { assertVaultScanAvailable, assertVaultScanClean, redactVaultText } from "./execution-context.wire.js";

export { planTurnCommitCore } from "./dispatch-commit.core.js";
export { buildClaimedTurnContextCore } from "./dispatch-exec.core.js";
export { insertSignalInTxn } from "./signal-store.wire.js";
export { beginInFlightTurn, endInFlightTurn, inImmediateTxn } from "./store-txn.wire.js";
export { spawnPreparedWorker } from "./worker.wire.js";

export { parseRuntimeInstanceConfigCore } from "./instance-config.core.js";
export { requireRegistryMessageSpecCore, requireResolvedSqlCore } from "./dispatch-shared.core.js";
