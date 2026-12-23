import {
  type ApplyResult,
  type ChangeClass,
  DiagCode,
  type Diagnostic,
  type Principal,
  type RegistryJson,
  type RiskCard,
  type RuntimeEnv,
  cmpLex,
  createCapcliError,
  createDiagnostic,
  hasOwn,
  objectEntries,
} from "@capcli/protocol";
import { canonicalizeJcs } from "./contracts-dts.core.js";
import { analyzeDeltaCore, diffGoldenNamesCore } from "./diff-delta.core.js";

export const checkGoldenDiffCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): readonly Diagnostic[] =>
  diffGoldenNamesCore(prevRegistry, nextRegistry).map((name) =>
    createDiagnostic({
      code: DiagCode.E_APPROVAL_REQUIRED,
      remedy: `golden fixture ${name} modified or removed`,
      culprit: "caller",
      nextCommand: "capcli apply",
    }),
  );

export function classifyBundleDiffCore(prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): ChangeClass {
  if (prevRegistry === null) return "additive_surface";
  if (
    objectEntries(prevRegistry.cells).some(
      ([id, prev]) => !hasOwn(nextRegistry.cells, id) || (!prev.retired && nextRegistry.cells[id]?.retired === true),
    )
  )
    return "retire";
  if (checkGoldenDiffCore(prevRegistry, nextRegistry).length > 0) return "golden_edit";
  const delta = analyzeDeltaCore(prevRegistry, nextRegistry);
  if (delta.loosening) return "loosening";
  if (delta.tightening) return "tightening";
  return delta.additiveSurface ? "additive_surface" : "additive_test";
}

export const computeChangedCellIdsCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): readonly string[] => {
  const prevCells = prevRegistry?.cells ?? {};
  return [...new Set([...Object.keys(prevCells), ...Object.keys(nextRegistry.cells)])].sort(cmpLex).filter((id) => {
    const p = prevCells[id];
    const n = nextRegistry.cells[id];
    return p === undefined || n === undefined || canonicalizeJcs(p) !== canonicalizeJcs(n);
  });
};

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
): "auto" | "confirm" {
  if (changeClass === "loosening" && hasAuthorityOrEgressDelta) return "confirm";
  if (hasAuthorityOrEgressDelta && !(env === "dev" && principal === "human")) return "confirm";
  if (changeClass === "additive_test" || changeClass === "tightening") return "auto";
  if (changeClass === "additive_surface") return env === "prod" ? "confirm" : "auto";
  return env === "dev" && principal === "human" ? "auto" : "confirm";
}

export const buildSemanticRiskCardCore = (
  prevRegistry: RegistryJson | null,
  nextRegistry: RegistryJson,
  affectedCells: number,
): RiskCard => {
  const delta = analyzeDeltaCore(prevRegistry, nextRegistry);
  return {
    authority_delta: delta.authority,
    egress_delta: delta.egress,
    golden_changed: [...diffGoldenNamesCore(prevRegistry, nextRegistry)],
    affected_cells: affectedCells,
  };
};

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
