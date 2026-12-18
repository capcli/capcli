import { buildViewDefinition, executeViewQuery, openEngineStore, parseRegistryJson, readActiveBundle } from "@capcli/engine";
import type {
  Diagnostic,
  EngineStoreHandle,
  RegistryJson,
  RegistryViewEntry,
  SchemaNode,
  StagedBundleArtifact,
  VerifyOptions,
  VerifyStageResult,
} from "@capcli/protocol";
import { checkCellAstPurityCore } from "./ast-purity.core";
import { checkRefReachabilityCore, detectNearDuplicateCellsCore } from "./contracts.core";
import { checkGoldenDiffCore } from "./diff.core";
import { readSafeRetireMetricsAdapter } from "./governance-store.adapter";
import { createScenarioHarness } from "./scenario-run.wire";
import { parseAndProveViewSqlCore } from "./sql-proof.core";
import { typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
import { collectPendingUpcasts } from "./upcast.wire";
import { cloneSnapshotFileAdapter, nowMsGovAdapter } from "./verify.adapter";
import { assertViewTenantIsolationCore, buildViewTestParamsCore, checkSafeRetireCore, toStageDiagnosticCore } from "./verify.core";
import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types";

export function runAstPurityStage(sources: StagedSourceTexts, options: VerifyOptions): VerifyStageResult {
  const start = nowMsGovAdapter();
  const diagnostics: readonly Diagnostic[] = [
    ...verifyLibCeilings(sources.libFileLocs),
    ...Object.values(sources.cellSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText, options.sliceCell)),
    ...Object.values(sources.resourceSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText)),
    ...Object.values(sources.scenarioSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText)),
  ];
  return { stage: "compile_ast", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics };
}

export function runCompileStage(
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
  options: VerifyOptions,
): { readonly stage: VerifyStageResult; readonly inferredRights: Readonly<Record<string, readonly string[]>> } {
  const start = nowMsGovAdapter();
  const results = Object.entries(artifacts.cellModules).map(
    ([cellId, cellEntry]) =>
      [
        cellId,
        verifyCellAstAndCeilings(
          cellEntry.sourceText,
          cellEntry.module.manifest,
          cellEntry.module.fixtures,
          cellEntry.workerJsBytes.byteLength,
          artifacts.systemManifest.limits.max_indexes,
        ),
      ] as const,
  );
  const diagnostics = [...typecheckBundleSources(stagingDir, options.tsLibDir ?? ""), ...results.flatMap(([, res]) => res.diagnostics)];
  const inferredRights = options.inferRights ? Object.fromEntries(results.map(([id, res]) => [id, res.inferredRights])) : {};
  return {
    stage: { stage: "compile_ast", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics },
    inferredRights,
  };
}

function buildStateSchemas(artifacts: ExtractedBundleArtifacts): Record<string, SchemaNode> {
  return Object.fromEntries(
    Object.entries(artifacts.cellModules).flatMap(([id, e]) =>
      e.module.manifest.state_schema !== null ? ([[id, e.module.manifest.state_schema]] as const) : [],
    ),
  );
}

export function proveWorkspaceViews(artifacts: ExtractedBundleArtifacts): {
  readonly provenViews: Readonly<Record<string, RegistryViewEntry>>;
  readonly stage: VerifyStageResult;
} {
  const start = nowMsGovAdapter();
  const stateSchemas = buildStateSchemas(artifacts);
  const provenViews: Record<string, RegistryViewEntry> = {};
  const diagnostics: Diagnostic[] = [];
  for (const [viewId, viewSpec] of Object.entries(artifacts.views)) {
    try {
      provenViews[viewId] = parseAndProveViewSqlCore(viewId, viewSpec.sql, stateSchemas);
    } catch (err) {
      diagnostics.push(toStageDiagnosticCore(err, "E_VERIFY_VIEW"));
    }
  }
  return { provenViews, stage: { stage: "views", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics } };
}

export function runViewsIsolationStage(
  snapStore: EngineStoreHandle,
  provenViews: Readonly<Record<string, RegistryViewEntry>>,
  viewProofStage: VerifyStageResult,
  artifacts: ExtractedBundleArtifacts,
): VerifyStageResult {
  const start = nowMsGovAdapter();
  const diagnostics = [...viewProofStage.diagnostics];
  for (const [viewId, entry] of Object.entries(provenViews)) {
    const viewSpec = artifacts.views[viewId];
    if (viewSpec === undefined) continue;
    try {
      const def = buildViewDefinition(viewId, viewSpec.sql, entry);
      const params = buildViewTestParamsCore(entry);
      const resA = executeViewQuery(snapStore, def, { scopeKey: "tenant_a", params });
      const resB = executeViewQuery(snapStore, def, { scopeKey: "tenant_b", params });
      diagnostics.push(...assertViewTenantIsolationCore(viewId, resA.items, resB.items));
    } catch (err) {
      diagnostics.push(toStageDiagnosticCore(err, "E_VERIFY_VIEW"));
    }
  }
  return {
    stage: "views",
    ok: diagnostics.length === 0,
    duration_ms: viewProofStage.duration_ms + (nowMsGovAdapter() - start),
    diagnostics,
  };
}

function runBundleScenarios(snapPath: string, stagingDir: string, artifacts: ExtractedBundleArtifacts): readonly Diagnostic[] {
  const startMs = nowMsGovAdapter();
  const diagnostics: Diagnostic[] = [];
  for (const [idx, spec] of artifacts.scenarios.entries()) {
    const isolatedPath = cloneSnapshotFileAdapter(snapPath, stagingDir, `scenario_${idx}`);
    const store = openEngineStore(isolatedPath);
    try {
      spec.run(createScenarioHarness(store, stagingDir, artifacts, spec.scopeKey, startMs));
    } catch (err) {
      diagnostics.push(toStageDiagnosticCore(err, "E_VERIFY_SCENARIO"));
    } finally {
      store.close();
    }
  }
  return diagnostics;
}

export async function runSnapshotAndTailStages(
  store: EngineStoreHandle,
  snapStore: EngineStoreHandle,
  stagingDir: string,
  snapPath: string,
  staged: StagedBundleArtifact,
  artifacts: ExtractedBundleArtifacts,
): Promise<readonly VerifyStageResult[]> {
  const snapStart = nowMsGovAdapter();
  const { bundle: prevBundle } = readActiveBundle(store);
  const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJson(prevBundle.registry_json) : null;
  const snapDiags = [...checkSafeRetireCore(prevRegistry, staged.registry, readSafeRetireMetricsAdapter(snapStore))];
  try {
    await collectPendingUpcasts(snapStore, stagingDir, staged.registry, artifacts.systemManifest.limits.timeout_ms);
  } catch (err) {
    snapDiags.push(toStageDiagnosticCore(err, "E_VERIFY_AST"));
  }
  const snapStage: VerifyStageResult = {
    stage: "snapshot",
    ok: snapDiags.length === 0,
    duration_ms: nowMsGovAdapter() - snapStart,
    diagnostics: snapDiags,
  };
  const scenStart = nowMsGovAdapter();
  const scenRunDiags = runBundleScenarios(snapPath, stagingDir, artifacts);
  const scenDiags = [...scenRunDiags, ...checkRefReachabilityCore(staged.registry), ...detectNearDuplicateCellsCore(staged.registry)];
  const scenStage: VerifyStageResult = {
    stage: "scenarios",
    ok: scenDiags.length === 0,
    duration_ms: nowMsGovAdapter() - scenStart,
    diagnostics: scenDiags,
  };
  const goldStart = nowMsGovAdapter();
  const goldDiags = checkGoldenDiffCore(prevRegistry, staged.registry);
  const goldStage: VerifyStageResult = {
    stage: "surface_golden",
    ok: goldDiags.length === 0,
    duration_ms: nowMsGovAdapter() - goldStart,
    diagnostics: goldDiags,
  };
  return [snapStage, scenStage, goldStage];
}
