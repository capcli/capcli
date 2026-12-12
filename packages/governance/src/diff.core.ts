import {
  type ChangeClass,
  type Diagnostic,
  type Principal,
  type RegistryJson,
  type RiskCard,
  type RuntimeEnv,
  UnimplementedError,
} from "@capcli/protocol";
import type { ApplyResult, PendingApplyRow, PendingApplyStatus, ThrashCheckResult } from "./apply.types";
import type { StagedBundleArtifact, VerifyReport } from "./verify.types";

export function checkGoldenDiffCore(_prevRegistry: RegistryJson | null, _nextRegistry: RegistryJson): readonly Diagnostic[] {
  throw new UnimplementedError("governance.checkGoldenDiff");
}

export function classifyBundleDiffCore(_prevRegistry: RegistryJson | null, _nextRegistry: RegistryJson): ChangeClass {
  throw new UnimplementedError("apply.classifyDiff");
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

export function executeApplyCutoverCore(_bundle: StagedBundleArtifact): ApplyResult {
  throw new UnimplementedError("apply.executeCutover");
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

export function resolvePendingApplyCore(_pendingId: string, _action: "approve" | "reject"): PendingApplyRow {
  throw new UnimplementedError("apply.managePending");
}

export function listPendingAppliesCore(_status?: PendingApplyStatus): readonly PendingApplyRow[] {
  throw new UnimplementedError("apply.listPending");
}

export function recordThrashDenialCore(_permitId: string, _pausedUntil: number | null): ThrashCheckResult {
  throw new UnimplementedError("thrash.recordDenial");
}

export function assembleVerifyReportCore(_staged: StagedBundleArtifact): VerifyReport {
  throw new UnimplementedError("governance.assembleReport");
}
