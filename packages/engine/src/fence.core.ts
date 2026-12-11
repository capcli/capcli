import { type SignalPrecondition, UnimplementedError, type ViewFenceSpec } from "@capcli/protocol";
import type { AdmissionEmitInput, AdmissionEmitResult } from "./driver.types";

export function evaluateAdmissionFenceCore(
  _precondition: SignalPrecondition | null,
  _liveEpoch: number,
  _targetKey: string,
  _fenceCols: readonly string[],
): void {
  throw new UnimplementedError("fence.evaluateAdmission");
}

export function evaluatePreTurnFenceCore(
  _fence: ViewFenceSpec | null,
  _actualSyncSha256: string,
  _liveEpoch: number,
  _expectedEpoch?: number,
): void {
  throw new UnimplementedError("fence.evaluatePreTurn");
}

export function admitSignalCore(_input: AdmissionEmitInput, _idempotencyKey: string): AdmissionEmitResult {
  throw new UnimplementedError("dispatch.admitSignal");
}

export function reclaimExpiredLeasesCore(_nowMs: number): number {
  throw new UnimplementedError("dispatch.reclaimLeases");
}

export function replayDlqSignalCore(_signalId: string, _dryRun: boolean): AdmissionEmitResult {
  throw new UnimplementedError("dispatch.replayDlq");
}

export function cancelSignalCore(_cancelKey: string, _scopeKey: string): number {
  throw new UnimplementedError("dispatch.cancelSignal");
}
