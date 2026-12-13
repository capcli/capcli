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
  type ViewDefinition,
} from "@capcli/contracts";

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

export function buildViewDefinitionCore(_viewId: string, _sql: string, _entry: RegistryViewEntry): ViewDefinition {
  throw new UnimplementedError("governance.buildViewDefinition");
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
