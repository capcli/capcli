import {
  type ApplyResult,
  type ChangeClass,
  type Diagnostic,
  FROZEN_LIMITS,
  type Principal,
  type RegistryJson,
  type RiskCard,
  type RuntimeEnv,
  UnimplementedError,
  createCapcliError,
} from "@capcli/protocol";

export function checkGoldenDiffCore(_prevRegistry: RegistryJson | null, _nextRegistry: RegistryJson): readonly Diagnostic[] {
  throw new UnimplementedError("governance.checkGoldenDiff");
}

export function classifyBundleDiffCore(_prevRegistry: RegistryJson | null, _nextRegistry: RegistryJson): ChangeClass {
  throw new UnimplementedError("apply.classifyDiff");
}

export function computeChangedCellIdsCore(_prevRegistry: RegistryJson | null, _nextRegistry: RegistryJson): readonly string[] {
  throw new UnimplementedError("apply.computeChangedCellIds");
}

export function assertBaseBundleCasCore(actualBaseSha: string | null, expectedBaseSha: string | null | undefined): void {
  if (expectedBaseSha !== undefined && actualBaseSha !== expectedBaseSha) {
    throw createCapcliError(
      "E_CAS_DRIFT",
      `active bundle ${actualBaseSha ?? "none"} drifted from expected ${expectedBaseSha ?? "none"}`,
      "caller",
    );
  }
}

export function evaluateApplyGateMatrixCore(
  changeClass: ChangeClass,
  env: RuntimeEnv,
  principal: Principal,
  hasAuthorityOrEgressDelta: boolean,
): "auto" | "confirm" {
  if (changeClass === "additive_test" || changeClass === "tightening") return "auto";
  if (changeClass === "additive_surface") return env === "prod" ? "confirm" : "auto";
  if (changeClass === "loosening" && hasAuthorityOrEgressDelta) return "confirm";
  if (env === "dev" && principal === "human") return "auto";
  return "confirm";
}

export function buildSemanticRiskCardCore(
  _prevRegistry: RegistryJson | null,
  _nextRegistry: RegistryJson,
  _affectedCells: number,
): RiskCard {
  throw new UnimplementedError("apply.buildRiskCard");
}

export function buildApplyDecisionCore(
  _bundleSha: string,
  _changeClass: ChangeClass,
  _outcome: ApplyResult["outcome"],
  _riskCard: RiskCard,
  _pendingId?: string | undefined,
  _snapshotId?: string | undefined,
): ApplyResult {
  throw new UnimplementedError("apply.buildDecision");
}

export function assertApplyIntentCore(principal: Principal, env: RuntimeEnv, intent: string | undefined): void {
  if (principal !== "agent" || env === "dev") return;
  if (intent === undefined || intent.length === 0 || intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `agent apply requires --intent <= ${FROZEN_LIMITS.MAX_INTENT_CHARS} chars`, "caller");
  }
}

export function assertPendingApplyQuotaCore(pendingForRoot: number, maxPending: number): void {
  if (pendingForRoot >= maxPending) {
    throw createCapcliError(
      "E_QUEUE_FULL",
      `pending applies ${pendingForRoot} reached cap ${maxPending}`,
      "caller",
      pendingForRoot,
      maxPending,
    );
  }
}
