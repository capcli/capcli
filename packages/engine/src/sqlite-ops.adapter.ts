import {
  type AdmissionEmitInput,
  type AdmissionEmitResult,
  type DispatchCycleResult,
  type EngineStoreHandle,
  type IoExecutionResult,
  type IoReply,
  type JcsObject,
  type JcsValue,
  type LifecycleSweepResult,
  type PrometheusSnapshot,
  type ReconcileIoInput,
  type SnapshotBackupResult,
  UnimplementedError,
  type WaitStatus,
} from "@capcli/protocol";
import type { IoOutboxQuotaRecord, RawAdmissionRows, RawTurnRows, ReadonlyViewRows, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
import type { JournalRow, SignalRow } from "./store.types";

export function insertAdmittedSignalAdapter(
  _store: EngineStoreHandle,
  _input: AdmissionEmitInput,
  _resolvedTarget: string,
  _auditPayload: JcsValue,
  _idempotencyKey: string,
): AdmissionEmitResult {
  throw new UnimplementedError("sqlite.insertAdmittedSignal");
}

export function readAdmissionRowsAdapter(
  _store: EngineStoreHandle,
  _cellType: string,
  _partitionKey: string,
  _scopeKey: string,
  _permitId: string,
  _corrId?: string,
): RawAdmissionRows {
  throw new UnimplementedError("sqlite.readAdmissionRows");
}

export function readTurnRowsAdapter(_store: EngineStoreHandle, _signal: SignalRow): RawTurnRows {
  throw new UnimplementedError("sqlite.readTurnRows");
}

export function claimNextSignalsAdapter(_store: EngineStoreHandle, _leaseUntil: number, _limit: number): readonly SignalRow[] {
  throw new UnimplementedError("sqlite.claimSignals");
}

export function preDebitPermitBudgetAdapter(_store: EngineStoreHandle, _permitId: string, _units: number): void {
  throw new UnimplementedError("sqlite.preDebitPermitBudget");
}

export function stageIoProbeOutboxAdapter(_store: EngineStoreHandle, _signal: SignalRow): DispatchCycleResult {
  throw new UnimplementedError("sqlite.stageIoProbeOutbox");
}

export function commitTurnPlanAdapter(_store: EngineStoreHandle, _plan: TurnCommitPlan): DispatchCycleResult {
  throw new UnimplementedError("sqlite.commitSignalTurn");
}

export function commitTurnFaultPlanAdapter(_store: EngineStoreHandle, _plan: TurnFaultPlan): DispatchCycleResult {
  throw new UnimplementedError("sqlite.recordSignalFault");
}

export function insertDeniedJournalAdapter(_store: EngineStoreHandle, _row: Omit<JournalRow, "seq">): void {
  throw new UnimplementedError("sqlite.insertDeniedJournal");
}

export function readJournalByCorrAdapter(_store: EngineStoreHandle, _corrId: string): readonly JournalRow[] {
  throw new UnimplementedError("sqlite.readJournalByCorr");
}

export function reclaimExpiredLeasesAdapter(_store: EngineStoreHandle, _nowMs: number): number {
  throw new UnimplementedError("sqlite.reclaimLeases");
}

export function replayDlqSignalAdapter(_store: EngineStoreHandle, _signalId: string, _dryRun: boolean): AdmissionEmitResult {
  throw new UnimplementedError("sqlite.replayDlq");
}

export function cancelSignalAdapter(_store: EngineStoreHandle, _cancelKey: string, _scopeKey: string): number {
  throw new UnimplementedError("sqlite.cancelSignal");
}

export function readWaitSignalStatusAdapter(_store: EngineStoreHandle, _corrId: string, _timeoutMs: number): Promise<WaitStatus> {
  throw new UnimplementedError("sqlite.waitCorrSettled");
}

export function claimPendingIoOutboxIdsAdapter(_store: EngineStoreHandle, _nowMs: number, _limit: number): readonly string[] {
  throw new UnimplementedError("sqlite.claimPendingIoOutboxIds");
}

export function readIoOutboxItemAdapter(_store: EngineStoreHandle, _outboxId: string): IoOutboxQuotaRecord {
  throw new UnimplementedError("sqlite.readIoOutbox");
}

export function markIoOutboxResultAdapter(_store: EngineStoreHandle, _outboxId: string, _result: IoExecutionResult): void {
  throw new UnimplementedError("sqlite.markIoResult");
}

export function reconcileAmbiguousIoAdapter(_store: EngineStoreHandle, _input: ReconcileIoInput, _normalizedReply: IoReply): boolean {
  throw new UnimplementedError("sqlite.reconcileIo");
}

export function executeReadonlyViewQueryAdapter(
  _store: EngineStoreHandle,
  _sql: string,
  _params: JcsObject,
  _limit: number,
  _afterKey?: string,
  _cutKey?: string,
): ReadonlyViewRows {
  throw new UnimplementedError("sqlite.queryViewRo");
}

export function readPrometheusSnapshotAdapter(_store: EngineStoreHandle): PrometheusSnapshot {
  throw new UnimplementedError("sqlite.readMetrics");
}

export function readColdJournalRowsAdapter(_store: EngineStoreHandle, _cutoffTs: number): readonly JournalRow[] {
  throw new UnimplementedError("sqlite.readColdJournalRows");
}

export function deleteArchivedJournalRowsAdapter(_store: EngineStoreHandle, _maxSeq: number): number {
  throw new UnimplementedError("sqlite.deleteArchivedJournalRows");
}

export function sweepLifecycleRowsAdapter(_store: EngineStoreHandle, _nowMs: number): Omit<LifecycleSweepResult, "archivedJournalRows"> {
  throw new UnimplementedError("sqlite.lifecycleSweep");
}

export function vacuumBackupAdapter(_store: EngineStoreHandle, _destDir: string): SnapshotBackupResult {
  throw new UnimplementedError("sqlite.vacuumBackup");
}

export function restoreSnapshotFileAdapter(_dbPath: string, _snapshotPath: string): void {
  throw new UnimplementedError("sqlite.restoreSnapshot");
}

export function readAttentionSnapshotAdapter(
  _store: EngineStoreHandle,
  _scopeKey: string,
): { readonly quarantined: number; readonly dlq: number; readonly ambiguousIo: number; readonly awaitingApproval: number } {
  throw new UnimplementedError("sqlite.readAttentionSnapshot");
}
