import {
  type ChangeClass,
  type Diagnostic,
  type Principal,
  type RegistryJson,
  type RiskCard,
  type RuntimeEnv,
  UnimplementedError,
} from "@capcli/protocol";
import type { ApplyResult } from "./apply.types";

export function checkGoldenDiffCore(_prevRegistry: RegistryJson | null, _nextRegistry: RegistryJson): readonly Diagnostic[] {
  throw new UnimplementedError("governance.checkGoldenDiff");
}

export function classifyBundleDiffCore(_prevRegistry: RegistryJson | null, _nextRegistry: RegistryJson): ChangeClass {
  throw new UnimplementedError("apply.classifyDiff");
}

export function computeChangedCellIdsCore(_prevRegistry: RegistryJson | null, _nextRegistry: RegistryJson): readonly string[] {
  throw new UnimplementedError("apply.computeChangedCellIds");
}

export function assertBaseBundleCasCore(_actualBaseSha: string | null, _expectedBaseSha: string | undefined): void {
  throw new UnimplementedError("apply.assertBaseBundleCas");
}

export function evaluateApplyGateMatrixCore(_changeClass: ChangeClass, _env: RuntimeEnv, _principal: Principal): "auto" | "confirm" {
  throw new UnimplementedError("apply.gateMatrix");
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

export function assertApplyIntentCore(_principal: Principal, _intent: string | undefined): void {
  throw new UnimplementedError("apply.assertIntent");
}
