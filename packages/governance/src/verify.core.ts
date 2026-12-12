import { type Diagnostic, type JcsObject, type RegistryJson, type TurnViewData, UnimplementedError } from "@capcli/protocol";
import type { StagedBundleArtifact, VerifyReport, VerifyStageResult } from "./verify.types";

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

export function checkSafeRetireCore(_prevRegistry: RegistryJson | null, _nextRegistry: RegistryJson): readonly Diagnostic[] {
  throw new UnimplementedError("governance.checkSafeRetire");
}
