import { type SignalPrecondition, UnimplementedError, type ViewFenceSpec } from "@capcli/protocol";
import type { AdmissionEmitInput, AdmissionEmitResult, DispatchCycleResult } from "./driver.types";

export function evaluateAdmissionFenceCore(
  _precondition: SignalPrecondition | null,
  _liveEpoch: number,
  _targetKey: string,
  _fenceCols: readonly string[],
): void {
  throw new UnimplementedError("fence.evaluateAdmission");
}

export function evaluatePreTurnFenceCore(_fence: ViewFenceSpec | null, _actualSyncSha256: string): void {
  throw new UnimplementedError("fence.evaluatePreTurn");
}

export function admitSignalCore(_dbPath: string, _input: AdmissionEmitInput, _idempotencyKey: string): AdmissionEmitResult {
  throw new UnimplementedError("dispatch.admitSignal");
}

export function runDispatchTickCore(_dbPath: string, _bundleDir: string, _nowMs: number): DispatchCycleResult {
  throw new UnimplementedError("dispatch.runTick");
}
