import { type SignalPrecondition, type TurnInputEnvelope, UnimplementedError, type ViewFenceSpec } from "@capcli/protocol";
import type { ClaimedTurnContext } from "./store.types";
import type { SignalRow } from "./store.types";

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

export function computeLeaseExpiryCore(_nowMs: number, _leaseTtlMs: number): number {
  throw new UnimplementedError("dispatch.computeLeaseExpiry");
}

export function assertCellTurnBudgetCore(_attempts: number, _maxAttempts: number): void {
  throw new UnimplementedError("dispatch.assertTurnBudget");
}

export function buildTurnInputCore(_signal: SignalRow, _nowMs: number, _ctx: ClaimedTurnContext): TurnInputEnvelope {
  throw new UnimplementedError("dispatch.buildTurnInput");
}
