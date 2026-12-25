import {
  type ApplyResult,
  type ChangeClass,
  DiagCode,
  type Principal,
  type RiskCard,
  type RuntimeEnv,
  createCapcliError,
} from "@capcli/protocol";

/** Apply-gate policy: who may apply what, and the decision record shape. Pure. */
type ApplyGateDecision = "auto" | "confirm";

export function assertBaseBundleCasCore(actualBaseSha: string | null, expectedBaseSha: string | null | undefined): void {
  if (expectedBaseSha !== undefined && actualBaseSha !== expectedBaseSha) {
    throw createCapcliError({
      code: DiagCode.E_CAS_DRIFT,
      remedy: `active bundle ${actualBaseSha ?? "none"} drifted from expected ${expectedBaseSha ?? "none"}`,
      culprit: "caller",
    });
  }
}

export function evaluateApplyGateMatrixCore(
  changeClass: ChangeClass,
  env: RuntimeEnv,
  principal: Principal,
  hasAuthorityOrEgressDelta: boolean,
): ApplyGateDecision {
  if (changeClass === "loosening" && hasAuthorityOrEgressDelta) return "confirm";
  if (hasAuthorityOrEgressDelta && !(env === "dev" && principal === "human")) return "confirm";
  if (changeClass === "additive_test" || changeClass === "tightening") return "auto";
  if (changeClass === "additive_surface") return env === "prod" ? "confirm" : "auto";
  return env === "dev" && principal === "human" ? "auto" : "confirm";
}

export const buildApplyDecisionCore = (input: {
  readonly bundleSha: string;
  readonly changeClass: ChangeClass;
  readonly outcome: ApplyResult["outcome"];
  readonly riskCard: RiskCard;
  readonly pendingId?: string | undefined;
  readonly snapshotId?: string | undefined;
}): ApplyResult => {
  const { bundleSha, changeClass, outcome, riskCard, pendingId, snapshotId } = input;
  return {
    outcome,
    bundle_sha256: bundleSha,
    change_class: changeClass,
    risk_card: riskCard,
    ...(pendingId !== undefined ? { pending_id: pendingId } : {}),
    ...(snapshotId !== undefined ? { snapshot_id: snapshotId } : {}),
  };
};

export function assertQueuedApplyQuota(pendingForRoot: number, maxPending: number): void {
  if (pendingForRoot >= maxPending) {
    throw createCapcliError({
      code: DiagCode.E_QUEUE_FULL,
      remedy: `pending applies ${pendingForRoot} reached cap ${maxPending}`,
      culprit: "caller",
      measured: pendingForRoot,
      ceiling: maxPending,
    });
  }
}
