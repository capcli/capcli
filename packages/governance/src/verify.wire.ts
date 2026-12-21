import {
  buildViewDefinition,
  commitCutoverFullAtomic,
  compressBundleCells,
  countLiveCellsByType,
  executeViewQuery,
  nowMs,
  parseRegistryJson,
  readActiveBundle,
} from "@capcli/engine";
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
import { canonicalizeJcs, createDiagnostic, findDiagnosticCode } from "@capcli/protocol";
import { computeModuleComplexitiesCore, enforceLibCeilingsCore, enforceVerifyCeilingsCore } from "./ast-metrics.core";
import { checkCellAstPurityCore } from "./ast-purity.core";
import { inferCellRightsCore } from "./ast-rights.core";
import { runScenarioBundleAdapter } from "./bundler.adapter";
import { checkGoldenDiffCore } from "./diff.core";
import { checkRefReachabilityCore, detectNearDuplicateCellsCore } from "./graph-checks.core";
import { readSafeRetireMetricsAdapter } from "./safe-retire.adapter";
import { parseAndProveViewSqlCore } from "./sql-proof.core";
import { collectTypecheckSupportFiles, readDirectoryTsFilesAdapter } from "./staging.adapter";
import { readTsLibFilesAdapter, resolveTsLibDirAdapter } from "./ts-lib-cache.adapter";
import { runTypecheckFilesCore } from "./ts-typecheck.core";
import { collectPendingUpcasts } from "./upcast.wire";
import { assertViewTenantIsolationCore, buildViewTestParamsCore, checkSafeRetireCore, toStageDiagnosticCore } from "./verify.core";
import type { ExtractedBundleArtifacts, ScenarioHarnessArtifacts, StagedSourceTexts } from "./verify.types";

export function runAstPurityStage(sources: StagedSourceTexts, options: VerifyOptions): VerifyStageResult {
  const start = nowMs();
  const diagnostics: readonly Diagnostic[] = [
    ...enforceLibCeilingsCore(sources.libFileLocs),
    ...Object.values(sources.libSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText, options.sliceCell)),
    ...Object.values(sources.cellSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText, options.sliceCell)),
    ...sources.cellSupportSources.flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText, options.sliceCell)),
    ...Object.values(sources.resourceSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText)),
    ...Object.values(sources.scenarioSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText)),
  ];
  return { stage: "ast_purity", ok: diagnostics.length === 0, duration_ms: nowMs() - start, diagnostics };
}

export function runCompileStage(
  stagingDir: string,
  sources: StagedSourceTexts,
  artifacts: ExtractedBundleArtifacts,
  options: VerifyOptions,
): { readonly stage: VerifyStageResult; readonly inferredRights: Readonly<Record<string, readonly string[]>> } {
  const start = nowMs();
  const results = Object.entries(artifacts.cellModules).map(([cellId, cellEntry]) => {
    const supportTexts = sources.cellSupportSources.filter((s) => s.cellId === cellId).map((s) => s.sourceText);
    const complexities = [cellEntry.sourceText, ...supportTexts].flatMap(computeModuleComplexitiesCore);
    const ceilingDiags = enforceVerifyCeilingsCore(
      cellEntry.module.manifest,
      cellEntry.module.fixtures,
      complexities,
      cellEntry.workerJsBytes.byteLength,
      artifacts.systemManifest.limits.max_indexes,
    );
    return [cellId, { diagnostics: ceilingDiags, inferredRights: inferCellRightsCore(cellEntry.sourceText) }] as const;
  });
  const stagedFiles = { ...readDirectoryTsFilesAdapter(stagingDir), ...collectTypecheckSupportFiles(stagingDir, sources) };
  const effectiveLib = options.tsLibDir !== undefined && options.tsLibDir.length > 0 ? options.tsLibDir : resolveTsLibDirAdapter();
  const diagnostics = [
    ...runTypecheckFilesCore(stagedFiles, readTsLibFilesAdapter(effectiveLib)),
    ...results.flatMap(([, res]) => res.diagnostics),
  ];
  const inferredRights = options.inferRights ? Object.fromEntries(results.map(([id, res]) => [id, res.inferredRights])) : {};
  return {
    stage: { stage: "compile", ok: diagnostics.length === 0, duration_ms: nowMs() - start, diagnostics },
    inferredRights,
  };
}

function buildStateSchemas(artifacts: ExtractedBundleArtifacts): Record<string, SchemaNode> {
  return Object.fromEntries(
    Object.entries(artifacts.registryCells).flatMap(([id, e]) => (e.state_schema !== null ? ([[id, e.state_schema]] as const) : [])),
  );
}

export function buildScenarioHarnessArtifacts(artifacts: ExtractedBundleArtifacts): ScenarioHarnessArtifacts {
  const cellManifests = Object.fromEntries(Object.entries(artifacts.cellModules).map(([id, e]) => [id, e.module.manifest]));
  return {
    systemManifest: artifacts.systemManifest,
    registryCells: artifacts.registryCells,
    views: artifacts.views,
    resources: artifacts.resources,
    cellManifests,
  };
}

export function proveWorkspaceViews(artifacts: ExtractedBundleArtifacts): {
  readonly provenViews: Readonly<Record<string, RegistryViewEntry>>;
  readonly stage: VerifyStageResult;
} {
  const start = nowMs();
  const stateSchemas = buildStateSchemas(artifacts);
  const provenViews: Record<string, RegistryViewEntry> = {};
  const diagnostics: Diagnostic[] = [];
  for (const [viewId, viewSpec] of Object.entries(artifacts.views)) {
    try {
      provenViews[viewId] = parseAndProveViewSqlCore(viewId, viewSpec.sql, stateSchemas);
    } catch (err) {
      diagnostics.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), "E_VERIFY_VIEW"));
    }
  }
  return {
    provenViews,
    stage: { stage: "view_proof", ok: diagnostics.length === 0, duration_ms: nowMs() - start, diagnostics },
  };
}

export function runViewsIsolationStage(
  snapStore: EngineStoreHandle,
  provenViews: Readonly<Record<string, RegistryViewEntry>>,
  viewProofStage: VerifyStageResult,
  artifacts: ExtractedBundleArtifacts,
): VerifyStageResult {
  const start = nowMs();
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
      diagnostics.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), "E_VERIFY_VIEW"));
    }
  }
  return {
    stage: "view_isolation",
    ok: diagnostics.length === 0,
    duration_ms: viewProofStage.duration_ms + (nowMs() - start),
    diagnostics,
  };
}

async function runBundleScenarios(
  stagingDir: string,
  bundleDir: string,
  snapPath: string,
  artifacts: ExtractedBundleArtifacts,
  startMs: number,
): Promise<readonly Diagnostic[]> {
  const outcomes = await runScenarioBundleAdapter(
    stagingDir,
    bundleDir,
    snapPath,
    artifacts.scenarioFiles,
    buildScenarioHarnessArtifacts(artifacts),
    startMs,
  );
  return outcomes
    .filter((o) => !o.ok)
    .map((o) => {
      const label = o.id.split("/").pop() ?? o.id;
      return createDiagnostic(findDiagnosticCode(o.code) ?? "E_VERIFY_SCENARIO", `scenario ${label}: ${o.message}`, "cell");
    });
}

export async function runSnapshotAndTailStages(
  store: EngineStoreHandle,
  snapStore: EngineStoreHandle,
  stagingDir: string,
  snapPath: string,
  bundleDir: string,
  staged: StagedBundleArtifact,
  artifacts: ExtractedBundleArtifacts,
  sliceCell?: string,
): Promise<readonly VerifyStageResult[]> {
  const snapStart = nowMs();
  const { bundle: prevBundle } = readActiveBundle(store);
  const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJson(prevBundle.registry_json) : null;
  const snapDiags =
    sliceCell !== undefined
      ? []
      : [
          ...checkSafeRetireCore(
            prevRegistry,
            staged.registry,
            readSafeRetireMetricsAdapter(snapStore),
            countLiveCellsByType(snapStore, Object.keys(staged.registry.cells)),
          ),
        ];
  try {
    const { cellUpgrades, signalUpgrades } = await collectPendingUpcasts(
      snapStore,
      bundleDir,
      staged.registry,
      artifacts.systemManifest.limits.timeout_ms,
    );
    commitCutoverFullAtomic(snapStore, {
      bundle: {
        bundle_sha256: staged.bundle_sha256,
        registry_json: canonicalizeJcs(staged.registry),
        contracts_dts: staged.contracts_dts,
        artifacts_zst: compressBundleCells(staged.cell_js_files),
      },
      expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
      cellUpgrades,
      signalUpgrades,
      cellIndexes: Object.fromEntries(Object.entries(staged.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.indexes])),
      cellSchemaVers: Object.fromEntries(
        Object.entries(staged.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.schema_ver]),
      ),
      maxIndexes: staged.registry.limits.max_indexes,
      nowMs: snapStart,
    });
  } catch (err) {
    snapDiags.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), "E_VERIFY_AST"));
  }
  const snapStage: VerifyStageResult = {
    stage: "snapshot",
    ok: snapDiags.length === 0,
    duration_ms: nowMs() - snapStart,
    diagnostics: snapDiags,
  };
  const scenStart = nowMs();
  const scenRunDiags = sliceCell !== undefined ? [] : await runBundleScenarios(stagingDir, bundleDir, snapPath, artifacts, snapStart);
  const scenStage: VerifyStageResult = {
    stage: "scenarios",
    ok: scenRunDiags.length === 0,
    duration_ms: nowMs() - scenStart,
    diagnostics: scenRunDiags,
  };
  const goldStart = nowMs();
  const goldDiags = sliceCell !== undefined ? [] : checkGoldenDiffCore(prevRegistry, staged.registry);
  const goldStage: VerifyStageResult = {
    stage: "surface_golden",
    ok: true,
    requires_approval: goldDiags.length > 0,
    duration_ms: nowMs() - goldStart,
    diagnostics: goldDiags,
  };
  return [snapStage, scenStage, goldStage];
}

export const checkRegistryGraphDiags = (staged: StagedBundleArtifact, sliceCell?: string): readonly Diagnostic[] => [
  ...checkRefReachabilityCore(staged.registry, sliceCell !== undefined),
  ...detectNearDuplicateCellsCore(staged.registry),
];
