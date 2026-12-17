import { buildViewDefinition, executeViewQuery, openEngineStore, readActiveBundle } from "@capcli/engine";
import {
  CapcliDomainError,
  type Diagnostic,
  type EngineStoreHandle,
  type RegistryJson,
  type RegistryViewEntry,
  type SchemaNode,
  type StagedBundleArtifact,
  type VerifyOptions,
  type VerifyStageResult,
  createCapcliError,
} from "@capcli/protocol";
import { parseRegistryJson } from "./bundle.wire";
import { checkRefReachabilityCore, detectNearDuplicateCellsCore } from "./contracts.core";
import { checkGoldenDiffCore } from "./diff.core";
import { readSafeRetireMetricsAdapter } from "./governance-store.adapter";
import { createScenarioHarness } from "./scenario-run.wire";
import { parseAndProveViewSqlCore } from "./sql-proof.core";
import { checkSourceAstPurity, typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
import { collectPendingUpcasts } from "./upcast.wire";
import { cloneSnapshotFileAdapter, nowMsGovAdapter } from "./verify.adapter";
import { assertViewTenantIsolationCore, buildViewTestParamsCore, checkSafeRetireCore } from "./verify.core";
import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types";

export function runAstPurityStage(sources: StagedSourceTexts, options: VerifyOptions): VerifyStageResult {
  const start = nowMsGovAdapter();
  const diagnostics: Diagnostic[] = [...verifyLibCeilings(sources.libFileLocs)];
  for (const entry of Object.values(sources.cellSources)) {
    diagnostics.push(...checkSourceAstPurity(entry.filePath, entry.sourceText, options.sliceCell));
  }
  for (const entry of Object.values(sources.resourceSources)) {
    diagnostics.push(...checkSourceAstPurity(entry.filePath, entry.sourceText));
  }
  for (const entry of Object.values(sources.scenarioSources)) {
    diagnostics.push(...checkSourceAstPurity(entry.filePath, entry.sourceText));
  }
  return { stage: "compile_ast", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics };
}

export function runCompileStage(
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
  options: VerifyOptions,
): { readonly stage: VerifyStageResult; readonly inferredRights: Readonly<Record<string, readonly string[]>> } {
  const start = nowMsGovAdapter();
  const diagnostics = [...typecheckBundleSources(stagingDir, options.tsLibDir ?? "")];
  const inferredRights: Record<string, readonly string[]> = {};
  for (const [cellId, cellEntry] of Object.entries(artifacts.cellModules)) {
    const res = verifyCellAstAndCeilings(
      cellEntry.filePath,
      cellEntry.sourceText,
      cellEntry.module.manifest,
      cellEntry.module.fixtures,
      cellEntry.workerJsBytes.byteLength,
      artifacts.systemManifest.limits.max_indexes,
    );
    diagnostics.push(...res.diagnostics);
    if (options.inferRights) inferredRights[cellId] = res.inferredRights;
  }
  return {
    stage: { stage: "compile_ast", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics },
    inferredRights,
  };
}

function buildStateSchemas(artifacts: ExtractedBundleArtifacts): Record<string, SchemaNode> {
  const out: Record<string, SchemaNode> = {};
  for (const [cellId, cellEntry] of Object.entries(artifacts.cellModules)) {
    if (cellEntry.module.manifest.state_schema !== null) out[cellId] = cellEntry.module.manifest.state_schema;
  }
  return out;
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
      const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_VIEW", String(err), "cell").diagnostic;
      diagnostics.push(diag);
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
      const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_VIEW", String(err), "cell").diagnostic;
      diagnostics.push(diag);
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
      const diag =
        err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_SCENARIO", String(err), "cell").diagnostic;
      diagnostics.push(diag);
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
    const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_AST", String(err), "cell").diagnostic;
    snapDiags.push(diag);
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
