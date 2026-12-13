import { type SignalPrecondition, UnimplementedError, type ViewFenceSpec } from "@capcli/contracts";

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
