import {
  type DiagnosticCode,
  type EngineStoreHandle,
  type PendingApplyRow,
  type PendingApplyStatus,
  UnimplementedError,
} from "@capcli/protocol";
import type { SafeRetireMetrics } from "./verify.types";

export function countPendingAppliesForRootAdapter(_store: EngineStoreHandle, _rootId: string): number {
  throw new UnimplementedError("governance.countPendingForRoot");
}

export function insertPendingApplyAdapter(_store: EngineStoreHandle, _row: PendingApplyRow): PendingApplyRow {
  throw new UnimplementedError("governance.insertPendingApply");
}

export function listPendingAppliesAdapter(_store: EngineStoreHandle, _status?: PendingApplyStatus): readonly PendingApplyRow[] {
  throw new UnimplementedError("governance.listPendingApplies");
}

export function updatePendingApplyStatusAdapter(
  _store: EngineStoreHandle,
  _pendingId: string,
  _status: "approved" | "rejected",
): PendingApplyRow {
  throw new UnimplementedError("governance.updatePendingApplyStatus");
}

export function countAffectedCellsAdapter(_store: EngineStoreHandle, _cellIds: readonly string[]): number {
  throw new UnimplementedError("governance.countAffectedCells");
}

export function recordAndCountDenialsAdapter(
  _store: EngineStoreHandle,
  _permitId: string,
  _target: string,
  _errorCode: DiagnosticCode,
  _nowMs: number,
): number {
  throw new UnimplementedError("governance.recordAndCountDenials");
}

export function penalizePermitAdapter(
  _store: EngineStoreHandle,
  _permitId: string,
  _penaltyUnits: number,
  _pausedUntil: number | null,
): void {
  throw new UnimplementedError("governance.penalizePermit");
}

export function readSafeRetireMetricsAdapter(_store: EngineStoreHandle): SafeRetireMetrics {
  throw new UnimplementedError("governance.readSafeRetireMetrics");
}

export function setCutoverFenceAdapter(_store: EngineStoreHandle, _locked: boolean): void {
  throw new UnimplementedError("governance.setCutoverFence");
}

export function readLeasedTurnCountAdapter(_store: EngineStoreHandle): number {
  throw new UnimplementedError("governance.readLeasedTurnCount");
}

export function expireStaleSignalsAdapter(_store: EngineStoreHandle): number {
  throw new UnimplementedError("governance.expireStaleSignals");
}
