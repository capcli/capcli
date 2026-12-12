import type { EngineStoreHandle } from "@capcli/engine";
import { type DiagnosticCode, UnimplementedError } from "@capcli/protocol";
import type { PendingApplyRow, PendingApplyStatus } from "./apply.types";
import type { StagedBundleArtifact } from "./verify.types";

export function nowMsGovAdapter(): number {
  return Date.now();
}

export function insertPendingApplyAdapter(_store: EngineStoreHandle, _row: PendingApplyRow, _maxPending: number): PendingApplyRow {
  throw new UnimplementedError("apply.insertPending");
}

export function listPendingAppliesAdapter(_store: EngineStoreHandle, _status?: PendingApplyStatus): readonly PendingApplyRow[] {
  throw new UnimplementedError("apply.listPending");
}

export function updatePendingApplyStatusAdapter(
  _store: EngineStoreHandle,
  _pendingId: string,
  _status: "approved" | "rejected",
): PendingApplyRow {
  throw new UnimplementedError("apply.updatePendingStatus");
}

export function countAffectedCellsAdapter(_store: EngineStoreHandle, _cellIds: readonly string[]): number {
  throw new UnimplementedError("apply.countAffectedCells");
}

export function readStagedBundleAdapter(_store: EngineStoreHandle, _bundleSha: string): StagedBundleArtifact {
  throw new UnimplementedError("apply.readStagedBundle");
}

export function compressArtifactsZstAdapter(_cellJsFiles: Readonly<Record<string, Uint8Array>>): Uint8Array {
  throw new UnimplementedError("apply.compressArtifactsZst");
}

export function recordAndCountDenialsAdapter(
  _store: EngineStoreHandle,
  _permitId: string,
  _target: string,
  _errorCode: DiagnosticCode,
  _nowMs: number,
): number {
  throw new UnimplementedError("thrash.recordAndCountDenials");
}
