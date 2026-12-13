import { type CellMode, type Effect, type TransitionPair, type TurnInputEnvelope, UnimplementedError } from "@capcli/contracts";
import type { ClaimedTurnContext } from "./driver.types";
import type { SignalRow } from "./store.types";

export function computeLeaseExpiryCore(_nowMs: number, _leaseTtlMs: number): number {
  throw new UnimplementedError("dispatch.computeLeaseExpiry");
}

export function assertCellTurnBudgetCore(_attempts: number, _maxAttempts: number): void {
  throw new UnimplementedError("dispatch.assertTurnBudget");
}

export function buildTurnInputCore(_signal: SignalRow, _nowMs: number, _ctx: ClaimedTurnContext): TurnInputEnvelope {
  throw new UnimplementedError("dispatch.buildTurnInput");
}

export function validateDeclaredTransitionsCore(
  _preStatus: string | null,
  _nextStatus: string | null,
  _allowed: readonly TransitionPair[],
): void {
  throw new UnimplementedError("dispatch.validateTransitions");
}

export function extractMutatedStatusCore(_effects: readonly Effect[]): string | null {
  throw new UnimplementedError("dispatch.extractMutatedStatus");
}

export function assertSignalEffectsAllowedCore(_effects: readonly Effect[], _cellMode: CellMode, _requiredRights: readonly string[]): void {
  throw new UnimplementedError("dispatch.assertEffectsAllowed");
}

export function assertPreTurnPermitCore(_ctx: ClaimedTurnContext, _signal: SignalRow, _nowMs: number): void {
  throw new UnimplementedError("dispatch.assertPreTurnPermit");
}
