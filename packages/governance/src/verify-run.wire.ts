import {
  type WorkerRunOptions,
  countLiveCellsByType,
  createBackupSnapshot,
  loadExecutionContext,
  openEngineStore,
  parseRegistryJson,
  readActiveBundle,
  readInstanceConfig,
  syncInstanceConfigForStore,
  validateResourceSimMocks,
} from "@capcli/engine";
import { DiagCode, decodeUtf8Lossy, fromEntries, objectEntries, objectValues, utf8Bytes } from "@capcli/protocol";
import type {
  EngineStoreHandle,
  RegistryJson,
  RegistryViewEntry,
  SourceArchive,
  StagedBundleArtifact,
  VerifyOptions,
  VerifyReport,
  VerifyStageResult,
} from "@capcli/protocol";
import { createCapcliError, createDiagnostic, validateResourceSpec } from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { materializeBundleDirAdapter, writeContractsDtsAdapter } from "./bundle-fs.adapter.js";
import { buildBundleMetadata, loadAndBundleArtifacts, stageArchiveToDir } from "./bundle.wire.js";
import { runDeterminismStage } from "./determinism.wire.js";
import { checkGoldenDiffCore } from "./diff.core.js";
import { readSafeRetireMetricsAdapter } from "./safe-retire.adapter.js";
import { checkSafeRetireCore } from "./safe-retire.core.js";
import { buildScenarioStorePath, commitStagedBundleCutover, runBundleScenarios } from "./scenario-store.wire.js";
import { collectPendingUpcasts } from "./upcast.wire.js";
import { checkRegistryGraphDiagsCore } from "./registry-graph.core.js";
import { cleanupStagingDirAdapter, readStagedSourceTextsAdapter } from "./staging.adapter.js";
import { runAstPurityStage, runCompileStage } from "./verify-compile.wire.js";
import { assembleVerifyReportCore, toStageDiagnosticCore } from "./verify-report.core.js";
import { proveWorkspaceViews, runViewsIsolationStage } from "./verify-views.wire.js";
import type { ExtractedBundleArtifacts } from "./verify.types.js";



function collectBundleFiles(artifacts: ExtractedBundleArtifacts): Readonly<Record<string, Uint8Array>> {
  const cells = objectEntries(artifacts.cellModules).map(([id, entry]) => [`cells/${id}.js`, entry.workerJsBytes] as const);
  const views = objectEntries(artifacts.views).map(([id, v]) => [`views/${id}.sql`, utf8Bytes(v.sql)] as const);
  return fromEntries([...cells, ...views]);
}

function buildStagedBundle(
  archive: SourceArchive,
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
  provenViews: Readonly<Record<string, RegistryViewEntry>>,
): StagedBundleArtifact {
  return buildBundleMetadata({
    archive,
    bundleDir: stagingDir,
    systemManifest: artifacts.systemManifest,
    cells: artifacts.registryCells,
    views: provenViews,
    resources: artifacts.resources,
    cellJsFiles: collectBundleFiles(artifacts),
    vaultRefs: objectValues(artifacts.resources).flatMap((r) => r.vault_refs),
  });
}

function runResourcesStage(store: EngineStoreHandle, artifacts: ExtractedBundleArtifacts): VerifyStageResult {
  const start = nowMs();
  try {
    const config = readInstanceConfig(store);
    for (const res of objectValues(artifacts.resources)) {
      validateResourceSpec(res);
      validateResourceSimMocks(res);
      const ref = res.http.baseUrlRef.replace(/^endpoint:\/\//, "");
      if (config.sim.mode !== "mock" && config.sim.mode !== "dry-run" && config.endpoints[ref] === undefined) {
        throw createCapcliError({
          code: DiagCode.E_MISSING_SECRET,
          remedy: `missing endpoint binding ${res.http.baseUrlRef} for resource ${res.id}; add endpoints.${ref} to instance.json`,
          culprit: "caller",
        });
      }
    }
    return { stage: "resources", ok: true, duration_ms: nowMs() - start, diagnostics: [] };
  } catch (err) {
    return {
      stage: "resources",
      ok: false,
      duration_ms: nowMs() - start,
      diagnostics: [toStageDiagnosticCore(err instanceof Error ? err : String(err), DiagCode.E_VERIFY_RESOURCE)],
    };
  }
}

function writeWorktreeContractsDts(options: VerifyOptions, staged: StagedBundleArtifact): void {
  if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, staged.contracts_dts);
}

const starterDriftDiags = (archive: SourceArchive, staged: StagedBundleArtifact) => {
  const starter = archive.entries.find((e) => e.path === "contracts.d.ts");
  if (starter === undefined) return [];
  const text = decodeUtf8Lossy(starter.bytes);
  const normalize = (dts: string): string =>
    dts
      .replace(/import[^;]+;/, "")
      .replace(/"([A-Za-z_$][A-Za-z0-9_$]*)"(\??:)/g, "$1$2")
      .replace(/;/g, "")
      .replace(/,([\]}])/g, "$1")
      .replace(/\(\{/g, "{")
      .replace(/\}\)/g, "}")
      .replace(/\(([A-Za-z_$][A-Za-z0-9_$]*)\)/g, "$1")
      .replace(/\s+/g, "");
  return normalize(text) === normalize(staged.contracts_dts)
    ? []
    : [
        createDiagnostic({
          code: DiagCode.E_VERIFY_COMPILE,
          remedy:
            "committed contracts.d.ts starter is stale vs generated contracts; regenerate it (capcli verify writes .capcli/worktree/contracts.d.ts) and commit the result",
          culprit: "cell",
        }),
      ];
};

export async function materializeContractsDtsFromArchive(archive: SourceArchive): Promise<string> {
  const stagingDir = stageArchiveToDir(archive);
  try {
    const sources = readStagedSourceTextsAdapter(stagingDir);
    const artifacts = await loadAndBundleArtifacts(stagingDir, sources);
    const { provenViews } = proveWorkspaceViews(artifacts);
    const staged = buildStagedBundle(archive, stagingDir, artifacts, provenViews);
    return staged.contracts_dts;
  } finally {
    cleanupStagingDirAdapter(stagingDir);
  }
}

interface FullVerifyInput {
  readonly store: EngineStoreHandle;
  readonly stagingDir: string;
  readonly staged: StagedBundleArtifact;
  readonly artifacts: ExtractedBundleArtifacts;
  readonly compileStage: VerifyStageResult;
  readonly provenViews: Readonly<Record<string, RegistryViewEntry>>;
  readonly viewProofStage: VerifyStageResult;
  readonly inferredRights: Readonly<Record<string, readonly string[]>> | undefined;
  readonly sliceCell?: string | undefined;
}

async function executeFullVerify(input: FullVerifyInput): Promise<VerifyReport> {
  const { store, stagingDir, staged, artifacts, compileStage, provenViews, viewProofStage, inferredRights, sliceCell } = input;
  materializeBundleDirAdapter(stagingDir, staged);
  const bundleDir = `${stagingDir}/${staged.bundle_sha256}`;
  const detStage = await runDeterminismStage(bundleDir, artifacts, loadExecutionContext(store).workerOpts());
  const resStage = runResourcesStage(store, artifacts);
  const snap = createBackupSnapshot(store, stagingDir);
  const snapStore = openEngineStore(snap.filePath);
  try {
    const viewStage = runViewsIsolationStage(snapStore, provenViews, viewProofStage, artifacts);
    const tailStages = await runSnapshotAndTailStages({
      store,
      snapStore,
      stagingDir,
      snapPath: snap.filePath,
      bundleDir,
      staged,
      artifacts,
      sliceCell,
    });
    return assembleVerifyReportCore(staged, [compileStage, detStage, resStage, viewStage, ...tailStages], inferredRights);
  } finally {
    snapStore.close();
  }
}

function mergedCompileStageOf(
  archive: SourceArchive,
  staged: ReturnType<typeof buildBundleMetadata>,
  options: VerifyOptions,
  compiled: ReturnType<typeof runCompileStage>,
): VerifyStageResult {
  const diagnostics = options.contractsOnly
    ? compiled.stage.diagnostics
    : [
        ...compiled.stage.diagnostics,
        ...checkRegistryGraphDiagsCore(staged, options.sliceCell, compiled.inferredRights),
        ...starterDriftDiags(archive, staged),
      ];
  return { stage: "compile", ok: diagnostics.length === 0, duration_ms: compiled.stage.duration_ms, diagnostics };
}

export async function verifySystemArchive(store: EngineStoreHandle, archive: SourceArchive, options: VerifyOptions): Promise<VerifyReport> {
  syncInstanceConfigForStore(store);
  const stagingDir = stageArchiveToDir(archive);
  try {
    const sources = readStagedSourceTextsAdapter(stagingDir, options.sliceCell);
    const astStage = runAstPurityStage(sources, options);
    if (!astStage.ok) {
      const emptyStaged = buildBundleMetadata({
        archive,
        bundleDir: stagingDir,
        systemManifest: sources.systemManifest,
        cells: {},
        views: {},
        resources: {},
        cellJsFiles: {},
        vaultRefs: [],
      });
      return assembleVerifyReportCore(emptyStaged, [astStage]);
    }
    const fullSources =
      options.sliceCell !== undefined && options.sliceCell.length > 0 ? readStagedSourceTextsAdapter(stagingDir) : sources;
    const artifacts = await loadAndBundleArtifacts(stagingDir, fullSources, options.sliceCell);
    const { provenViews, stage: viewProofStage } = proveWorkspaceViews(artifacts);
    const staged = buildStagedBundle(archive, stagingDir, artifacts, provenViews);
    if (!viewProofStage.ok) return assembleVerifyReportCore(staged, [astStage, viewProofStage]);
    writeContractsDtsAdapter(`${stagingDir}/.capcli/worktree/contracts.d.ts`, staged.contracts_dts);
    const compiled = runCompileStage(stagingDir, sources, artifacts, options);
    const mergedCompileStage = mergedCompileStageOf(archive, staged, options, compiled);
    const inferred = options.inferRights ? compiled.inferredRights : undefined;
    if (!mergedCompileStage.ok) return assembleVerifyReportCore(staged, [astStage, mergedCompileStage], inferred);
    if (options.contractsOnly) {
      writeWorktreeContractsDts(options, staged);
      return assembleVerifyReportCore(staged, [astStage, mergedCompileStage], inferred);
    }
    if (options.fast) {
      writeWorktreeContractsDts(options, staged);
      return assembleVerifyReportCore(staged, [astStage, mergedCompileStage, viewProofStage], inferred);
    }
    const report = await executeFullVerify({
      store,
      stagingDir,
      staged,
      artifacts,
      compileStage: mergedCompileStage,
      provenViews,
      viewProofStage,
      inferredRights: inferred,
      sliceCell: options.sliceCell,
    });
    const fullStages = [astStage, ...report.stages];
    const fullReport = assembleVerifyReportCore(staged, fullStages, inferred);
    writeWorktreeContractsDts(options, staged);
    if (fullReport.ok && options.bundlesDir !== undefined) materializeBundleDirAdapter(options.bundlesDir, staged);
    return fullReport;
  } finally {
    cleanupStagingDirAdapter(stagingDir);
  }
}

interface SnapshotTailInput {
  readonly store: EngineStoreHandle;
  readonly snapStore: EngineStoreHandle;
  readonly stagingDir: string;
  readonly snapPath: string;
  readonly bundleDir: string;
  readonly staged: StagedBundleArtifact;
  readonly artifacts: ExtractedBundleArtifacts;
  readonly sliceCell?: string | undefined;
}

export async function runSnapshotAndTailStages(input: SnapshotTailInput): Promise<readonly VerifyStageResult[]> {
  const { store, snapStore, stagingDir, snapPath, bundleDir, staged, artifacts, sliceCell } = input;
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
    commitStagedBundleCutover({
      store: snapStore,
      staged,
      expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
      cellUpgrades,
      signalUpgrades,
      now: snapStart,
    });
  } catch (err) {
    snapDiags.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), DiagCode.E_VERIFY_AST));
  }
  const snapStage: VerifyStageResult = {
    stage: "snapshot",
    ok: snapDiags.length === 0,
    duration_ms: nowMs() - snapStart,
    diagnostics: snapDiags,
  };
  const scenStart = nowMs();
  const scenPath = sliceCell === undefined ? buildScenarioStorePath(stagingDir, snapStore, staged, snapStart) : snapPath;
  const scenRunDiags = sliceCell !== undefined ? [] : await runBundleScenarios(stagingDir, bundleDir, scenPath, artifacts, snapStart);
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
