import {
  type Culprit,
  type DiagnosticCode,
  type JcsObject,
  type JcsValue,
  type SignalPrecondition,
  type TurnOutputEnvelope,
  UnimplementedError,
  type WaitStatus,
} from "@capcli/protocol";
import type {
  AdmissionEmitInput,
  AdmissionEmitResult,
  DispatchCycleResult,
  IoExecutionResult,
  IoOutboxQuotaRecord,
  LifecycleSweepResult,
  PrometheusSnapshot,
  ReadonlyViewRows,
  ReconcileIoInput,
  SnapshotBackupResult,
} from "./driver.types";
import type { AdmissionContext, ClaimedTurnContext } from "./driver.types";
import type { EngineStoreHandle, SignalRow } from "./store.types";

export function insertAdmittedSignalAdapter(
  _store: EngineStoreHandle,
  _input: AdmissionEmitInput,
  _auditPayload: JcsValue,
  _idempotencyKey: string,
): AdmissionEmitResult {
  throw new UnimplementedError("sqlite.insertAdmittedSignal");
}

export function readAdmissionContextAdapter(
  _store: EngineStoreHandle,
  _target: string,
  _scopeKey: string,
  _precondition?: SignalPrecondition,
): AdmissionContext {
  throw new UnimplementedError("sqlite.readAdmissionContext");
}

export function readSignalTurnContextAdapter(_store: EngineStoreHandle, _signal: SignalRow): ClaimedTurnContext {
  throw new UnimplementedError("sqlite.readSignalTurnContext");
}

export function claimNextSignalsAdapter(_store: EngineStoreHandle, _bundleDir: string, _leaseUntil: number): readonly SignalRow[] {
  throw new UnimplementedError("sqlite.claimSignals");
}

export function commitSignalTurnAdapter(
  _store: EngineStoreHandle,
  _signalId: string,
  _output: TurnOutputEnvelope,
  _remainingBudget: number,
): DispatchCycleResult {
  throw new UnimplementedError("sqlite.commitSignalTurn");
}

export function recordSignalFaultAdapter(
  _store: EngineStoreHandle,
  _signalId: string,
  _errorCode: DiagnosticCode,
  _culprit: Culprit,
  _reason: string,
): DispatchCycleResult {
  throw new UnimplementedError("sqlite.recordSignalFault");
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

export function readIoOutboxItemAdapter(_store: EngineStoreHandle, _outboxId: string): IoOutboxQuotaRecord {
  throw new UnimplementedError("sqlite.readIoOutbox");
}

export function markIoOutboxResultAdapter(_store: EngineStoreHandle, _outboxId: string, _result: IoExecutionResult): void {
  throw new UnimplementedError("sqlite.markIoResult");
}

export function reconcileAmbiguousIoAdapter(_store: EngineStoreHandle, _input: ReconcileIoInput, _normalizedPayload: JcsValue): boolean {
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

export function runLifecycleSweepAdapter(
  _store: EngineStoreHandle,
  _nowMs: number,
  _journalArchiveDir: string | null,
): LifecycleSweepResult {
  throw new UnimplementedError("sqlite.lifecycleSweep");
}

export function vacuumBackupAdapter(_store: EngineStoreHandle, _destDir: string): SnapshotBackupResult {
  throw new UnimplementedError("sqlite.vacuumBackup");
}

export function restoreSnapshotFileAdapter(_dbPath: string, _snapshotPath: string): void {
  throw new UnimplementedError("sqlite.restoreSnapshot");
}
