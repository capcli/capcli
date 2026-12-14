import {
  type DiagnosticCode,
  type EngineStoreHandle,
  type PendingApplyRow,
  type PendingApplyStatus,
  UnimplementedError,
} from "@capcli/protocol";

export function insertPendingApplyAdapter(_store: EngineStoreHandle, _row: PendingApplyRow, _maxPending: number): PendingApplyRow {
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
