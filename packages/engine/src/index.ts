// @capcli/engine — frozen Section-3C contract surface for @capcli/governance and @capcli/surface/@capcli/cli.
// Shared runtime adapters (Agents 3 & 4 MUST reuse — zero local copies).
export {
  sha256HexAdapter,
  sha256BytesAdapter,
  hmacSha256HexAdapter,
  hmacSha256BytesAdapter,
  timingSafeEqBufAdapter,
  encodeBase64Adapter,
  encodeBase64BytesAdapter,
  decodeBase64Adapter,
  decodeBase64TextAdapter,
  decodeHexAdapter,
  verifyEd25519Adapter,
} from "./crypto.adapter";
export { nowMsAdapter, newUuidAdapter, sleepMsAdapter, utf8ByteLengthAdapter, stderrLogAdapter } from "./runtime.adapter";
export { readCappedStreamAdapter } from "./stream.adapter";
export { fetchWithHardenedRedirectsAdapter } from "./http.adapter";
export {
  writeFileAtomicAdapter,
  writeConfinedFileAdapter,
  readConfinedBytesAdapter,
  walkSafeDirAdapter,
  readOptionalFileTextAdapter,
  readFileBytesAdapter,
  fileExistsAdapter,
  readFreeDiskPctAdapter,
  readFileSizeAdapter,
  unlinkFileAdapter,
} from "./fs-safe.adapter";
export { resolveVaultSecretsAdapter, writeVaultSecretAdapter, reloadVaultCacheAdapter, clearVaultCacheAdapter } from "./vault.adapter";
export { redactSecrets, synthesizePiiCore, assertNoVaultLeakCore } from "./privacy.core";

export {
  openEngineStore,
  reconcileCellIndexes,
  repairQuarantinedCell,
  readActiveRegistry,
  readActiveRegistryJson,
  readActiveBundle,
  readActiveState,
  readInstanceConfig,
  assertEnvMatch,
  commitCutoverFullAtomic,
  hydrateBundleArtifacts,
  detectStoreIsolation,
  compressBundleCells,
  initRuntimeMeta,
} from "./store.wire";
export { withEngineDb, inImmediateTxn, openEngineDbAdapter, readBootPragmasAdapter } from "./sqlite-pool.adapter";
export { parseRegistryJsonCore, parseEngineRegistryCore, toEngineRegistryCore } from "./registry.core";
export { decodeSchemaNode } from "./registry.core";

// ---- Engine-owned governance, scenario & projection SQL ports (Section 3C exact names) ----
export {
  countPendingAppliesForRootAdapter,
  insertPendingApplyAdapter,
  listPendingAppliesAdapter,
  updatePendingApplyStatusAdapter,
  countAffectedCellsAdapter,
  countLiveCellsByTypeAdapter,
  recordDenialAndCountAdapter,
  penalizePermitAdapter,
  readLeasedTurnCountAdapter,
  expireStaleSignalsAdapter,
  setCutoverLockedAdapter,
  commitCutoverFullAtomicAdapter,
  readCellJsonStateAdapter,
  grantPermitFromGrantorAdapter,
  insertPermitAdapter,
  revokePermitAdapter,
  listPermitsAdapter,
  inspectPermitAdapter,
  readPermitByHashAdapter,
  readWebhookPermitAdapter,
  readActiveCellsAdapter,
  readRuntimeMetaAdapter,
  readAppliedBundleAdapter,
  readPendingUpcastCellsAdapter,
  readPendingUpcastSignalsAdapter,
  execSqliteDdlAdapter,
} from "./sqlite-governance.adapter";

export {
  readCommittedTransitionCountsAdapter,
  readCellSummariesAdapter,
  readCellSummaryByTypeAdapter,
  readCommittedCellJournalRowsAdapter,
  readJournalTurnsAdapter,
  readJournalTurnByIdAdapter,
  readJournalByCorrScopedAdapter,
  readSessionJournalRowsAdapter,
  readLastJournalRowAdapter,
  readResourceAmbiguousCountAdapter,
  executeReadonlyViewQueryAdapter,
  readPrometheusDbCountsAdapter,
  readAttentionSnapshotAdapter,
} from "./sqlite-queries.adapter";

export {
  insertAdmittedSignalInTxn,
  insertSignalInTxn,
  insertJournalInTxn,
  readAdmissionRowsInTxn,
  readTurnRowsAdapter,
  claimNextSignalsAdapter,
  preDebitPermitBudgetAdapter,
  commitTurnPlanAdapter,
  commitTurnFaultPlanAdapter,
  insertDeniedJournalAdapter,
  readJournalByCorrAdapter,
  reclaimExpiredLeasesAdapter,
  replayDlqSignalAdapter,
  cancelSignalAdapter,
} from "./sqlite-signals.adapter";

export {
  stageIoProbeOutboxAdapter,
  claimPendingIoOutboxIdsAdapter,
  readIoOutboxItemAdapter,
  markIoOutboxResultAdapter,
  reconcileAmbiguousIoAdapter,
  claimPendingScenarioOutboxAdapter,
  settleScenarioOutboxItemAdapter,
} from "./sqlite-outbox.adapter";

export {
  putBlobAdapter,
  getBlobAdapter,
  attachBlobRefAdapter,
  detachBlobRefsAdapter,
  sweepLifecycleRowsAdapter,
} from "./sqlite-blobs.adapter";

export {
  vacuumBackupAdapter,
  restoreSnapshotFileAdapter,
  checkpointSqliteTruncateAdapter,
  readDbInstanceIdAdapter,
  readColdJournalRowsAdapter,
  deleteArchivedJournalRowsAdapter,
} from "./sqlite-backup.adapter";

// ---- Admission / dispatch / IO / dry-run orchestration ----
export { admitSignal } from "./admission.wire";
export {
  executeTurnPrefetches,
  resolveFenceViewSha,
  resolveViewDefFromBundle,
  validateTurnOutputEffects,
  runDispatchTick,
  runDispatchBatchSync,
  reclaimExpiredLeases,
  waitCorrSettled,
  replayDlqSignal,
  cancelSignal,
  readJournalByCorr,
} from "./dispatch.wire";
export {
  assertAdmissionQueueSpaceCore,
  assertAdmissionTurnCeilingCore,
  buildAdmissionContextCore,
  buildClaimedTurnContextCore,
  buildDeniedJournalCore,
  buildDryRunTurnContextCore,
  buildFenceViewDefCore,
  buildSyntheticDryRunSignalCore,
  buildTurnInputCore,
  computeLeaseExpiryCore,
  computeWorkerBatchSizeCore,
  deriveRequiredRightCore,
  evaluateDryRunWouldDenyCore,
  extractFaultInfoCore,
  planTurnCommitCore,
  planTurnFaultCore,
  resolveDryRunMessageMetaCore,
  safeParseTargetCellPartsCore,
  validateDeclaredTransitionsCore,
  assertSignalEffectsAllowedCore,
  assertPreTurnPermitCore,
} from "./dispatch.core";
export {
  executeIoOutboxItem,
  runIoOutboxTick,
  reconcileAmbiguousIo,
} from "./io.wire";
export {
  assertIoRateQuotaCore,
  buildIoRequestHeadersCore,
  classifyIoResponseCore,
  classifyIoTransportFaultCore,
  normalizeIoReplyCore,
  parseIoReqParamsCore,
  resolveIoTargetUrlCore,
  resolveOutboxEndpointCore,
} from "./io.core";
export { simulateTurn } from "./dry-run.wire";

// ---- Permits ----
export {
  authenticatePermit,
  narrowScopeKey,
  grantPermit,
  grantPermitFromGrantor,
  revokePermit,
  listPermits,
  inspectPermit,
  authorizeRight,
  assertAgentIntent,
  resolveVaultSecrets,
  setVaultSecret,
  findApprovalGate,
} from "./permit.wire";
export {
  assertActivePermitCore,
  assertAgentIntentCore,
  assertPermitRowActiveCore,
  buildNewPermitRecordCore,
  canSatisfyTaintCore,
  findMatchingApprovalGateCore,
  matchPermitRightCore,
  narrowScopeKeyCore,
  parseRightsJsonCore,
  validateWebhookScopeCore,
} from "./permit.core";

// ---- Webhooks & metrics ----
export {
  handleWebhookIngress,
  renderPrometheusMetrics,
  startWebhookServer,
} from "./webhook.wire";
export {
  assertWebhookSignatureCore,
  buildWebhookSignaturePayloadCore,
  extractWebhookFieldsCore,
  formatWebhookTargetCore,
} from "./webhook.core";
export { formatMetricsPrometheusCore } from "./metrics.core";

// ---- Mirror / S3 / lifecycle / blobs ----
export {
  initMirrorSeed,
  claimMirrorOnBoot,
  shipWalChunks,
  flushMirrorCheckpoint,
  refreshMirrorHeartbeat,
  pushRestoredMirrorSnapshot,
} from "./mirror.wire";
export {
  buildMirrorBaseKeyCore,
  buildMirrorHeadKeyCore,
  buildMirrorWalChunkKeyCore,
  buildMirrorWalPrefixCore,
  buildMirrorArchiveKeyCore,
  buildMirrorIfMatchHeadersCore,
  buildMirrorIfNoneMatchHeadersCore,
  assertMirrorIdentityCore,
  decodeMirrorHeadCore,
  encodeMirrorHeadCore,
} from "./mirror.core";
export { s3GetObjectAdapter, s3ListKeysAdapter, s3PutObjectAdapter, s3DeleteObjectAdapter } from "./s3.adapter";
export {
  putBlob,
  getBlob,
  attachBlobRef,
  detachBlobRefs,
  runLifecycleSweep,
  createBackupSnapshot,
  restoreFromSnapshot,
  assertNoVaultLeak,
  synthesizePii,
} from "./data-lifecycle.wire";

// ---- Views / fence / privacy / store cores ----
export { executeViewQuery, buildViewDefinition } from "./view.wire";
export { evaluateAdmissionFenceCore, evaluatePreTurnFenceCore } from "./fence.core";
export { validateSchemaNodeCore } from "./json-schema.core";
export {
  assertBootPragmaCore,
  assertDiskMarginCore,
  assertEnvMatchCore,
  assertSafeDbPathCore,
  assertTxnBudgetCore,
  buildCellIndexDdlCore,
  buildCoreSchemaDdlCore,
  buildJournalArchiveFilenameCore,
  buildJournalIndexDdlCore,
  deriveStateDirFromDbPathCore,
  parseRuntimeInstanceConfigCore,
} from "./store.core";

// ---- Worker ----
export {
  cellWorkerPath,
  runColdCellWorker,
  runColdCellWorkerSync,
  runColdUpcastWorker,
  upcastFixtureInput,
} from "./worker.wire";
export {
  validateWorkerEgressCore,
  decodeTurnOutputCore,
  decodeUpcastOutputCore,
} from "./worker.core";

// ---- Shared types (re-export of the driver contract) ----
export type {
  BootPragmaSnapshot,
  ClaimedPrefetchRequest,
  ClaimedTurnContext,
  EngineRegistry,
  EgressFetchRequest,
  FaultInfo,
  FullCutoverCommitInput,
  HttpTransportResponse,
  IoOutboxQuotaRecord,
  PendingCellUpcastRow,
  PendingSignalUpcastRow,
  RawAdmissionRows,
  RawTurnRows,
  S3GetObjectResult,
  ScopedBlobRecord,
  TurnCommitPlan,
  TurnCellWritePlan,
  TurnFaultPlan,
} from "./driver.types";
export type {
  SignalRow,
  SignalInsert,
  JournalRow,
  JournalInsert,
  PermitRow,
  CellRow,
  IoOutboxRow,
  IoOutboxInsert,
  BlobRefRow,
} from "./store.types";
export type { WebhookCryptoDeps } from "./webhook.core";
