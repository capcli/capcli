import { CapcliDomainError, DIAGNOSTIC_CODE_PERMIT_INVALID, DiagCode, type DiagnosticCode, createCapcliError } from "@capcli/protocol";
import type { PreTurnDenial, PreTurnPolicyInput, PreTurnPolicyStage } from "./driver.types.js";
import { fenceDenialsCore } from "./fence.core.js";
import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKey } from "./permit.core.js";

const denial = (code: DiagnosticCode, remedy: string, measured?: number, ceiling?: number): PreTurnDenial => ({
  code,
  error: createCapcliError({ code, remedy, culprit: "caller", measured, ceiling }),
});

const scopeDenial = (input: PreTurnPolicyInput): PreTurnDenial | null => {
  try {
    narrowScopeKey(input.permitScopeKey, input.scopeKey);
    return null;
  } catch (err) {
    if (err instanceof CapcliDomainError) return { code: err.diagnostic.code, error: err };
    throw err;
  }
};

const permitStateDenials = (input: PreTurnPolicyInput): readonly (PreTurnDenial | null)[] => [
  input.permitRevoked || input.rootRevoked ? denial(DiagCode.E_PERMIT_REVOKED, "permit revoked") : null,
  !input.continuation && input.permitExpiresAt !== null && input.permitExpiresAt <= input.nowMs
    ? denial(DIAGNOSTIC_CODE_PERMIT_INVALID, "permit expired")
    : null,
  input.permitPausedUntil !== null && input.permitPausedUntil > input.nowMs ? denial(DiagCode.E_THRASH_COOLDOWN, "permit paused") : null,
  (!input.continuation && input.permitBudget <= 0) || input.rootBudget <= 0
    ? denial(DiagCode.E_BUDGET_EXHAUSTED, "permit budget exhausted")
    : null,
  scopeDenial(input),
];

const contextDenials = (input: PreTurnPolicyInput): readonly (PreTurnDenial | null)[] => [
  input.requiredRight !== undefined && !matchPermitRightCore(input.permitRights, input.requiredRight)
    ? denial(DiagCode.E_PERMISSION_DENIED, `permit missing required right ${input.requiredRight}`)
    : null,
  canSatisfyTaintCore(input.taint, input.requireClean)
    ? null
    : denial(DiagCode.E_TAINT_REJECTED, `untrusted signal rejected by ${input.target}`),
  input.cellQuarantined === true ? denial(DiagCode.E_CONTRACT_VIOLATION, `cell quarantined: ${input.target}`) : null,
];

export function collectPreTurnDenialsCore(input: PreTurnPolicyInput, stage: PreTurnPolicyStage = "all"): readonly PreTurnDenial[] {
  const candidates = [
    ...(stage === "fence" ? [] : [...permitStateDenials(input), ...contextDenials(input)]),
    ...(stage === "permit" ? [] : fenceDenialsCore(input)),
  ];
  const seen = new Set<DiagnosticCode>();
  const out: PreTurnDenial[] = [];
  for (const candidate of candidates) {
    if (candidate === null || seen.has(candidate.code)) continue;
    seen.add(candidate.code);
    out.push(candidate);
  }
  return out;
}

export function assertPreTurnPolicyCore(input: PreTurnPolicyInput, stage: PreTurnPolicyStage = "all"): void {
  const first = collectPreTurnDenialsCore(input, stage)[0];
  if (first !== undefined) throw first.error;
}

export type { PreTurnPolicyInput } from "./driver.types.js";
