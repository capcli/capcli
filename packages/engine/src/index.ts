export { decodeRegistryView, decodeResourceSpecCore } from "./registry.core.js";
export {
  disableWalAutocheckpoint,
  notifyStoreCommit,
  readInFlightTurnCount,
  subscribeStoreCommit,
  withEngineDb,
} from "./store-txn.wire.js";
export {
  assertEnvMatch,
  assertInstanceConfigNoDrift,
  assertWorkspaceSystemManifest,
  readInstanceFileConfig,
  syncInstanceConfigForStore,
  syncInstanceConfigFromFile,
} from "./instance-sync.wire.js";
export { deriveStateDirFromDbPathCore, isLiveDbPathCore, liveDbLockPathCore } from "./store-policy.core.js";
export {
  initRuntimeMeta,
  latchMirrorFenceOnError,
  parseStagedRegistryJson,
  readActiveBundle,
  readActiveRegistry,
  readActiveState,
  readInstanceConfig,
  readStoreCommitSeq,
} from "./store.wire.js";
export { commitCutoverFullAtomic } from "./cutover.wire.js";
export { repairQuarantinedCell } from "./cell-repair.wire.js";
export { compressBundleCells, unpackBundleZst } from "./bundle-archive.wire.js";
export type { BundleArchiveFormat, UnpackedBundle, UnpackedBundleFile } from "./bundle-archive.wire.js";
export { hydrateBundleArtifacts } from "./store-bundle.wire.js";
export type { HydratedBundleVerificationInput, HydratedBundleVerifier } from "./store-bundle.wire.js";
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
export { expireStaleSignals, readPendingUpcastCells, readPendingUpcastSignals } from "./cutover-commit.wire.js";
export { countAffectedCells, countLiveCellsByType, readActiveCells, readCellJsonState, readSnapshotCells } from "./cell.wire.js";
export type { CellSnapshotFilter } from "./cell.wire.js";
export { penalizePermit, recordDenialAndCount } from "./permit-table.wire.js";
export { cancelSignal, readLeasedTurnCount, readSignalsByCorrScoped, replayDlqSignal } from "./signal-store.wire.js";
export { reclaimDeadEpochLeases, reclaimExpiredLeases } from "./signal-claim.wire.js";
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
} from "./metrics-table.wire.js";
export type { EngineDbCounts } from "./metrics-table.wire.js";
export { readEngineMetricsSnapshot } from "./metrics.wire.js";
export { claimPendingScenarioOutbox } from "./outbox.wire.js";
export { markIoOutboxResult, reconcileAmbiguousIoRow, settleScenarioOutboxItem } from "./turn-commit.wire.js";
export { checkpointSqliteTruncate, readDbInstanceId } from "./sqlite-file.wire.js";
export { createBackupSnapshot, restoreFromSnapshot, restoreSnapshotFile, vacuumBackup } from "./backup-snapshot.wire.js";
export { runLifecycleSweep } from "./journal-archive.wire.js";
export { admitSignal, admitSignalWithoutVaultScanSync } from "./dispatch-admit.wire.js";
export { waitCorrSettled, waitForInFlightTurnsDrained } from "./wait.wire.js";
export { loadExecutionContext } from "./execution-context.wire.js";
export type { ExecutionContext } from "./execution-context.wire.js";
export { runDispatchTick } from "./dispatch.wire.js";
export { simulateTurn } from "./dispatch-simulate.wire.js";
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
export { assertMirrorNotFenced, assertMirrorSyncVerifiableSync, mirrorSyncEnabledForStore } from "./store-policy.core.js";
export {
  assertMirrorFreshForWrite,
  withMirrorFenceLatch,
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
export { synthesizePii } from "./pii-synth.core.js";
export { attachBlobRefRow, detachBlobRefsRow } from "./blob.wire.js";
export { getBlob, putBlob } from "./blob-store.wire.js";
export { assertRuntimeEnvConfig, resolveWorkerSandboxMode } from "./env-policy.wire.js";
export { cellWorkerPath, runColdCellWorker, runColdUpcastWorker, upcastFixtureInput } from "./worker.wire.js";
export type { UpcastFixtureInput, WorkerRunOptions } from "./worker.wire.js";
export {
  assertBundleManifestMatchesCore,
  buildBundleManifestCore,
  buildBundleManifestFromFilesCore,
} from "./bundle-manifest.core.js";
export { BUNDLE_SIG_FILENAME, parseBundleSigFileCore, sigContractFailCore, sigFailCore } from "./bundle-manifest-parse.core.js";
export type { BundleFilesInput, BundleManifestFile, BundleManifestV2, BundleSigFile } from "./bundle-manifest.types.js";
export type {
  AdmittedSignalInput,
  DedupSignalInput,
  PreparedTurnContext,
  ApprovalGateCandidateFact,
  BootPragmaSnapshot,
  ClaimedPrefetchRequest,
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
  EngineHandleOptions,
  SqlViewQueryFn,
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
  BlobRefRow,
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
  OpenEngineStoreInput,
  PermitRow,
  SignalInsert,
  SignalRow,
  StoreBootPolicy,
  StoreSessionMode,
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
  isCursorExpiredCore,
  rowEntryCore,
} from "./log.core.js";
export { createKernelBus, readBusToken, resolveServerBinCmd, writeBusToken } from "./bus.wire.js";
export { domainOrWrapCore, errMessageCore, ipcErrorPayloadCore, secretLeakErrorCore, upstreamErrorCore } from "./fault.core.js";
export type { IpcErrorPayloadCore } from "./fault.core.js";
export { assertSocketPathFitsCore, busSocketPath, busTokenPath, chanSocketPath } from "./bus.core.js";
export {
  assertServerDataDirCore,
  envForServerKind,
  serverBinCmdCore,
  serverBinPathCore,
  serverDataDirCore,
  spawnPolicyForServerKind,
} from "./server-policy.core.js";
export type { ServerBinStat, ServerSpawnPolicy } from "./server-policy.core.js";
export { startServerSupervisor } from "./supervisor.wire.js";
export type { KernelBusHandler, ServerSupervisor, SupervisorInput, SupervisorWebhookInput } from "./supervisor.wire.js";
export type { BusCallerContext, EmbeddedServerHandler, KernelBus, KernelBusOptions } from "./bus.wire.js";
export {
  assertBusRightCore,
  checkQueryResultCore,
  normalizeRegisteredViewsCore,
  propagateMinCommitSeqCore,
  requiredRightForMethodCore,
  restartBackoffMsCore,
  rightsForServerKindCore,
} from "./bus.core.js";
export { authorizeOutbox, claimOutboxLeases, claimPendingIoOutboxIds, readIoOutboxItem, settleOutboxFromServer } from "./outbox.wire.js";
export { readWebhookPermit, revokePermitRow } from "./permit-table.wire.js";
export type { ClaimOutboxOptions, OutboxSettleFact } from "./outbox.wire.js";
export { readJournalTailRows, readMinRetainedCommitSeq } from "./journal.wire.js";
export type { JournalTailFilter } from "./journal.wire.js";
export { bumpMutationSeq, readCommitSeq } from "./store-txn.wire.js";
export { ENGINE_SCHEMA_VERSION } from "./store-schema.core.js";
export { assertPermitRowActiveCore, isKernelRightCore } from "./permit.core.js";
export { assertVaultScanAvailable, assertVaultScanClean, redactVaultText, scanVaultText } from "./execution-context.wire.js";
export type { CutoverCommitResult, CutoverSwapFact } from "./cutover-commit.wire.js";

export { planTurnCommitCore } from "./dispatch-commit.core.js";
export { buildClaimedTurnContextCore } from "./dispatch-exec.core.js";
export { insertSignalInTxn } from "./signal-store.wire.js";
export { beginInFlightTurn, endInFlightTurn, inImmediateTxn } from "./store-txn.wire.js";
export { spawnPreparedWorker } from "./worker.wire.js";

export { parseRuntimeInstanceConfigCore } from "./instance-config.core.js";
export { registryMessageSpecCore, requireRegistryMessageSpecCore, requireResolvedSqlCore } from "./dispatch-shared.core.js";
