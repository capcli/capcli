import {
  type ChangeClass,
  type Diagnostic,
  type JcsObject,
  type Principal,
  type RegistryJson,
  type RiskCard,
  type RuntimeEnv,
  type TurnViewData,
  UnimplementedError,
} from "@capcli/protocol";
import type { ApplyResult, ThrashCheckResult } from "./apply.types";
import type { StagedBundleArtifact, VerifyReport, VerifyStageResult } from "./verify.types";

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

export function computeThrashCooldownCore(_denialCount: number, _nowMs: number): number | null {
  throw new UnimplementedError("thrash.computeCooldown");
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

export function buildThrashCheckResultCore(_denialCount: number, _pausedUntil: number | null): ThrashCheckResult {
  throw new UnimplementedError("thrash.buildResult");
}

export function buildFixturePrefetchedViewsCore(
  _prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
): Readonly<Record<string, TurnViewData>> {
  throw new UnimplementedError("verify.buildFixturePrefetched");
}

export function assembleVerifyReportCore(
  _staged: StagedBundleArtifact,
  _stages: readonly VerifyStageResult[],
  _inferredRights?: Readonly<Record<string, readonly string[]>>,
): VerifyReport {
  throw new UnimplementedError("governance.assembleReport");
}
