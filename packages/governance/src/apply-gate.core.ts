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

const additiveGateDecision = (changeClass: ChangeClass, env: RuntimeEnv, humanSandbox: boolean): ApplyGateDecision => {
  if (changeClass === "additive_test" || changeClass === "tightening") return "auto";
  if (changeClass === "additive_surface") return env === "prod" && !humanSandbox ? "confirm" : "auto";
  return humanSandbox ? "auto" : "confirm";
};

export function evaluateApplyGateMatrixCore(
  changeClass: ChangeClass,
  env: RuntimeEnv,
  principal: Principal,
  hasAuthorityOrEgressDelta: boolean,
): ApplyGateDecision {
  // Human steward in dev/sim (mock egress, no prod authority) applies
  // directly; agent applies and prod applies still confirm on delta.
  const humanSandbox = principal === "human" && (env === "dev" || env === "sim");
  if (changeClass === "loosening" && hasAuthorityOrEgressDelta) return "confirm";
  if (hasAuthorityOrEgressDelta && !humanSandbox) return "confirm";
  return additiveGateDecision(changeClass, env, humanSandbox);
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
