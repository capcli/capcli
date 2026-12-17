import {
  type CellFixtureTurn,
  type CellManifest,
  type Diagnostic,
  type JcsObject,
  type RegistryJson,
  type RegistryViewEntry,
  type StagedBundleArtifact,
  type TurnOutputEnvelope,
  type TurnViewData,
  UnimplementedError,
  type VerifyReport,
  type VerifyStageResult,
} from "@capcli/protocol";
import type { SafeRetireMetrics } from "./verify.types";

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

export function checkSafeRetireCore(
  _prevRegistry: RegistryJson | null,
  _nextRegistry: RegistryJson,
  _liveMetrics: SafeRetireMetrics,
): readonly Diagnostic[] {
  throw new UnimplementedError("governance.checkSafeRetire");
}

export function buildViewTestParamsCore(_entry: RegistryViewEntry): JcsObject {
  throw new UnimplementedError("governance.buildViewTestParams");
}

export function assertViewTenantIsolationCore(
  _viewId: string,
  _tenantARows: readonly JcsObject[],
  _tenantBRows: readonly JcsObject[],
): readonly Diagnostic[] {
  throw new UnimplementedError("governance.assertViewTenantIsolation");
}

export function resolveFixturePartitionKeyCore(_manifest: CellManifest, _fixture: CellFixtureTurn): string {
  throw new UnimplementedError("governance.resolveFixturePartitionKey");
}

export function assertFixtureExpectEffectsCore(
  _cellId: string,
  _fixture: CellFixtureTurn,
  _output: TurnOutputEnvelope,
): readonly Diagnostic[] {
  throw new UnimplementedError("governance.assertFixtureExpectEffects");
}

export function extractTargetCellAndMessageCore(_target: string): { readonly cellId: string; readonly msgName: string } {
  throw new UnimplementedError("governance.extractTargetCellAndMessage");
}
