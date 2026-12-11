import { type Taint, UnimplementedError } from "@capcli/protocol";
import type { VaultRef } from "@capcli/protocol";
import type { AuthenticatedPermit, PermitAuthContext, PermitGrantInput, PermitGrantResult, PermitSummary } from "./driver.types";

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

export function authenticatePermitCore(_ctx: PermitAuthContext): AuthenticatedPermit {
  throw new UnimplementedError("permit.authenticate");
}

export function grantPermitCore(_input: PermitGrantInput): PermitGrantResult {
  throw new UnimplementedError("permit.grant");
}

export function revokePermitCore(_permitId: string): boolean {
  throw new UnimplementedError("permit.revoke");
}

export function listPermitsCore(_scopeKey?: string): readonly PermitSummary[] {
  throw new UnimplementedError("permit.list");
}

export function inspectPermitCore(_permitId: string): PermitSummary | null {
  throw new UnimplementedError("permit.inspect");
}

export function penalizePermitCore(_permitId: string, _penaltyUnits: number, _pausedUntil: number | null): void {
  throw new UnimplementedError("permit.penalize");
}

export function assertVaultRefsResolvedCore(_vaultRefs: readonly VaultRef[]): Readonly<Record<string, string>> {
  throw new UnimplementedError("permit.resolveVault");
}
