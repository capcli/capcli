import { type AuthenticatedPermit, type PermitAuthContext, type Taint, UnimplementedError } from "@capcli/contracts";
import type { PermitRow } from "./store.types";

export function matchPermitRightCore(_grantedRights: readonly string[], _requiredRight: string): boolean {
  throw new UnimplementedError("permit.matchRight");
}

export function narrowScopeKeyCore(_permitScope: string, _requestedScope?: string): string {
  throw new UnimplementedError("permit.narrowScopeKey");
}

export function canSatisfyTaintCore(_signalTaint: Taint, _requireClean: boolean): boolean {
  throw new UnimplementedError("permit.canSatisfyTaint");
}

export function debitTurnBudgetCore(_currentBudget: number, _units: number): number {
  throw new UnimplementedError("permit.debitBudget");
}

export function validateWebhookScopeCore(_resolvedScope: string): string {
  throw new UnimplementedError("permit.validateWebhookScope");
}

export function assertActivePermitCore(_row: PermitRow | null, _ctx: PermitAuthContext, _nowMs: number): AuthenticatedPermit {
  throw new UnimplementedError("permit.assertActive");
}
