import {
  type ChangeClass,
  type Diagnostic,
  type DiagnosticCode,
  type Principal,
  type RegistryJson,
  type RiskCard,
  type RuntimeEnv,
  UnimplementedError,
} from "@capcli/protocol";
import type { ApplyOptions, ApplyResult, PendingApplyRow, PendingApplyStatus, ThrashCheckResult } from "./apply.types";
import type { SourceArchive, StagedBundleArtifact, VerifyOptions, VerifyReport } from "./verify.types";

export function checkGoldenDiffCore(_prevBundleSha: string | null, _nextRegistry: RegistryJson): readonly Diagnostic[] {
  throw new UnimplementedError("governance.checkGoldenDiff");
}

export function runVerifyPipelineCore(_storeDbPath: string, _archive: SourceArchive, _options: VerifyOptions): VerifyReport {
  throw new UnimplementedError("governance.runVerify");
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

export function executeApplyCutoverCore(
  _storeDbPath: string,
  _bundle: StagedBundleArtifact,
  _options: ApplyOptions,
  _snapshotId: string,
): ApplyResult {
  throw new UnimplementedError("apply.executeCutover");
}

export function managePendingApplyCore(_storeDbPath: string, _pendingId: string, _action: "approve" | "reject"): PendingApplyRow {
  throw new UnimplementedError("apply.managePending");
}

export function recordThrashDenialCore(
  _storeDbPath: string,
  _permitId: string,
  _target: string,
  _errorCode: DiagnosticCode,
  _nowMs: number,
): ThrashCheckResult {
  throw new UnimplementedError("thrash.recordDenial");
}

export function computeThrashCooldownCore(_denialCount: number, _nowMs: number): number | null {
  throw new UnimplementedError("thrash.computeCooldown");
}

export function listPendingAppliesCore(_storeDbPath: string, _status?: PendingApplyStatus): readonly PendingApplyRow[] {
  throw new UnimplementedError("apply.listPending");
}
