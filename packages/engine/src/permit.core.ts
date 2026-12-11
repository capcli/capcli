import { type Taint, UnimplementedError, type VaultRef } from "@capcli/protocol";
import type { AuthenticatedPermit, PermitAuthContext, PermitGrantInput, PermitGrantResult } from "./driver.types";

export function matchPermitRightCore(_grantedRights: readonly string[], _requiredRight: string): boolean {
  throw new UnimplementedError("permit.matchRight");
}

export function narrowScopeKeyCore(_permitScope: string, _requestedScope?: string): string {
  throw new UnimplementedError("permit.narrowScopeKey");
}

export function canSatisfyTaintCore(_signalTaint: Taint, _requireClean: boolean): boolean {
  throw new UnimplementedError("permit.canSatisfyTaint");
}

export function authenticatePermitCore(_dbPath: string, _ctx: PermitAuthContext): AuthenticatedPermit {
  throw new UnimplementedError("permit.authenticate");
}

export function grantPermitCore(_dbPath: string, _input: PermitGrantInput): PermitGrantResult {
  throw new UnimplementedError("permit.grant");
}

export function revokePermitCore(_dbPath: string, _permitId: string): boolean {
  throw new UnimplementedError("permit.revoke");
}

export function assertVaultRefsResolvedCore(_vaultRefs: readonly VaultRef[]): Readonly<Record<string, string>> {
  throw new UnimplementedError("permit.resolveVault");
}

export function debitTurnBudgetCore(_currentBudget: number, _units: number): number {
  throw new UnimplementedError("permit.debitBudget");
}

export function validateWebhookScopeCore(_resolvedScope: string): string {
  throw new UnimplementedError("permit.validateWebhookScope");
}
