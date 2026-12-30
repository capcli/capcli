import {
  type AuthenticatedPermit,
  DiagCode,
  type DiagnosticCode,
  FROZEN_LIMITS,
  type PermitAuthContext,
  type PermitGrantInput,
  type PermitGrantResult,
  type PermitSummary,
  type Principal,
  type RuntimeEnv,
  type Taint,
  canonicalizeJcs,
  createCapcliError,
  isArrayOf,
  parseJcs,
} from "@capcli/protocol";
import type { PermitRow } from "./store.types.js";

export function parseRightsJsonCore(rightsJson: string): readonly string[] {
  const parsed = parseJcs(rightsJson);
  if (!isArrayOf(parsed) || !parsed.every((r): r is string => typeof r === "string")) {
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt permit rights_json", culprit: "engine" });
  }
  return parsed;
}

export const isKernelRightCore = (right: string): boolean =>
  right === "view:journal" ||
  right === "bundle:swap" ||
  /^view:[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/.test(right) ||
  /^outbox:claim:[a-z][a-z0-9_-]*$/.test(right);

export function matchPermitRightCore(grantedRights: readonly string[], requiredRight: string): boolean {
  for (const granted of grantedRights) {
    if (granted === "*" || granted === requiredRight) return true;
    if ((granted.endsWith(".*") || granted.endsWith(":*")) && requiredRight.startsWith(granted.slice(0, -1))) return true;
  }
  return false;
}

export function assertAgentIntentCore(principal: Principal, env: RuntimeEnv, intent: string | undefined, requireInNonDev = true): void {
  if (principal !== "agent") return;
  if (env === "dev" || (env !== "prod" && !requireInNonDev)) return;
  if (intent === undefined || intent.length === 0 || intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `agent operation requires --intent <= ${FROZEN_LIMITS.MAX_INTENT_CHARS} chars`,
      culprit: "caller",
    });
  }
}

export function narrowScopeKey(permitScope: string, requestedScope?: string): string {
  if (permitScope.length === 0) throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "empty permit scope", culprit: "caller" });
  if (requestedScope === undefined) return permitScope;
  if (requestedScope.length === 0)
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "empty requested scope", culprit: "caller" });
  if (permitScope === "*" || requestedScope === permitScope) return requestedScope;
  throw createCapcliError({
    code: DiagCode.E_SCOPE_DENIED,
    remedy: `scope ${requestedScope} escapes permit scope ${permitScope}`,
    culprit: "caller",
  });
}

export const canSatisfyTaintCore = (signalTaint: Taint, requireClean: boolean): boolean => !requireClean || signalTaint === "clean";

export function assertActivePermitCore(row: PermitRow | null, ctx: PermitAuthContext, nowMs: number): AuthenticatedPermit {
  if (!ctx.bearerToken) throw createCapcliError({ code: DiagCode.E_PERMIT_INVALID, remedy: "missing permit token", culprit: "caller" });
  const active = assertPermitRowActiveCore(row, "permit", nowMs);
  const parsedRights = parseRightsJsonCore(active.rights_json);
  return {
    id: active.id,
    root_id: active.root_id,
    principal: active.principal,
    taint: active.taint,
    scope_key: active.scope_key,
    rights: parsedRights,
    turn_budget: active.turn_budget,
  };
}

interface PermitLivenessInput {
  readonly revoked: boolean;
  readonly expiresAt: number | null;
  readonly pausedUntil: number | null;
  readonly budget: number | null;
  readonly continuation?: boolean | undefined;
  readonly nowMs: number;
}

export function permitLivenessDenialsCore(
  input: PermitLivenessInput,
): readonly { readonly code: DiagnosticCode; readonly remedy: string }[] {
  const out: { readonly code: DiagnosticCode; readonly remedy: string }[] = [];
  if (input.revoked) out.push({ code: DiagCode.E_PERMIT_REVOKED, remedy: "permit revoked" });
  if (input.continuation !== true && input.expiresAt !== null && input.expiresAt <= input.nowMs)
    out.push({ code: DiagCode.E_PERMIT_INVALID, remedy: "permit expired" });
  if (input.pausedUntil !== null && input.pausedUntil > input.nowMs)
    out.push({ code: DiagCode.E_THRASH_COOLDOWN, remedy: "permit paused" });
  if (input.budget !== null && input.continuation !== true && input.budget <= 0)
    out.push({ code: DiagCode.E_BUDGET_EXHAUSTED, remedy: "permit budget exhausted" });
  return out;
}

export function assertPermitRowActiveCore(row: PermitRow | null, label: string, nowMs: number): PermitRow {
  if (row === null) throw createCapcliError({ code: DiagCode.E_PERMIT_INVALID, remedy: `missing ${label}`, culprit: "caller" });
  const denied = permitLivenessDenialsCore({
    revoked: row.revoked_at !== null,
    expiresAt: row.expires_at,
    pausedUntil: row.paused_until,
    budget: row.turn_budget,
    nowMs,
  })[0];
  if (denied !== undefined)
    throw createCapcliError({
      code: denied.code,
      remedy: denied.remedy.replace(/^permit/, label),
      culprit: "caller",
    });
  return row;
}

export function buildNewPermitRecordCore(
  input: PermitGrantInput,
  scopedKey: string,
  permitId: string,
  rawToken: string,
  tokenHash: string,
): { readonly row: PermitRow; readonly result: PermitGrantResult } {
  if (!Number.isInteger(input.turn_budget) || input.turn_budget < 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "turn_budget must be non-negative int" });
  if (scopedKey.length === 0) throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "empty scope_key" });
  return {
    row: {
      id: permitId,
      root_id: input.root_id === "root" ? permitId : input.root_id,
      token_hash: tokenHash,
      principal: input.principal,
      taint: input.taint,
      scope_key: scopedKey,
      rights_json: canonicalizeJcs([...input.rights]),
      webhook_resource: input.webhook_resource ?? null,
      turn_budget: input.turn_budget,
      paused_until: null,
      expires_at: input.expires_at ?? null,
      revoked_at: null,
    },
    result: {
      permit_id: permitId,
      token: rawToken,
      root_id: input.root_id === "root" ? permitId : input.root_id,
      principal: input.principal,
      taint: input.taint,
      scope_key: scopedKey,
      turn_budget: input.turn_budget,
    },
  };
}

export function permitSummaryCore(row: PermitRow): PermitSummary {
  const { token_hash: _tokenHash, rights_json, ...summary } = row;
  return { ...summary, rights: parseRightsJsonCore(rights_json) };
}
