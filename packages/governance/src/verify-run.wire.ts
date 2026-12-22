import {
  type WorkerRunOptions,
  createBackupSnapshot,
  nowMs,
  openEngineStore,
  readInstanceConfig,
  syncInstanceConfigForStore,
  validateResourceSimMocks,
} from "@capcli/engine";
import type {
  EngineStoreHandle,
  RegistryViewEntry,
  SourceArchive,
  StagedBundleArtifact,
  VerifyOptions,
  VerifyReport,
  VerifyStageResult,
} from "@capcli/protocol";
import { createCapcliError, createDiagnostic, validateResourceSpecCore } from "@capcli/protocol";
import { materializeBundleDirAdapter, writeContractsDtsAdapter } from "./bundle-fs.adapter.js";
import { buildBundleMetadata, loadAndBundleArtifacts, stageArchiveToDir } from "./bundle.wire.js";
import { runDeterminismStage } from "./determinism.wire.js";
import { cleanupStagingDirAdapter, readStagedSourceTextsAdapter } from "./staging.adapter.js";
import { assembleVerifyReportCore, checkRegistryGraphDiagsCore, toStageDiagnosticCore } from "./verify.core.js";
import type { ExtractedBundleArtifacts } from "./verify.types.js";
import {
  proveWorkspaceViews,
  runAstPurityStage,
  runCompileStage,
  runSnapshotAndTailStages,
  runViewsIsolationStage,
} from "./verify.wire.js";

const storeWorkerOpts = (store: EngineStoreHandle): WorkerRunOptions => {
  const config = readInstanceConfig(store);
  return { sandbox: config.worker?.sandbox, env: config.env };
};

function collectBundleFiles(artifacts: ExtractedBundleArtifacts): Readonly<Record<string, Uint8Array>> {
  const enc = new TextEncoder();
  const cells = Object.entries(artifacts.cellModules).map(([id, entry]) => [`cells/${id}.js`, entry.workerJsBytes] as const);
  const views = Object.entries(artifacts.views).map(([id, v]) => [`views/${id}.sql`, enc.encode(v.sql)] as const);
  return Object.fromEntries([...cells, ...views]);
}

function buildStagedBundle(
  archive: SourceArchive,
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
  provenViews: Readonly<Record<string, RegistryViewEntry>>,
): StagedBundleArtifact {
  return buildBundleMetadata(
    archive,
    stagingDir,
    artifacts.systemManifest,
    artifacts.registryCells,
    provenViews,
    artifacts.resources,
    collectBundleFiles(artifacts),
    Object.values(artifacts.resources).flatMap((r) => r.vault_refs),
  );
}

function runResourcesStage(store: EngineStoreHandle, artifacts: ExtractedBundleArtifacts): VerifyStageResult {
  const start = nowMs();
  try {
    const config = readInstanceConfig(store);
    for (const res of Object.values(artifacts.resources)) {
      validateResourceSpecCore(res);
      validateResourceSimMocks(res);
      const ref = res.http.baseUrlRef.replace(/^endpoint:\/\//, "");
      if (config.sim.mode !== "mock" && config.sim.mode !== "dry-run" && config.endpoints[ref] === undefined) {
        throw createCapcliError(
          "E_MISSING_SECRET",
          `missing endpoint binding ${res.http.baseUrlRef} for resource ${res.id}; add endpoints.${ref} to instance.json`,
          "caller",
        );
      }
    }
    return { stage: "resources", ok: true, duration_ms: nowMs() - start, diagnostics: [] };
  } catch (err) {
    return {
      stage: "resources",
      ok: false,
      duration_ms: nowMs() - start,
      diagnostics: [toStageDiagnosticCore(err instanceof Error ? err : String(err), "E_VERIFY_RESOURCE")],
    };
  }
}

function writeWorktreeContractsDts(options: VerifyOptions, staged: StagedBundleArtifact): void {
  if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, staged.contracts_dts);
}

const starterDriftDiags = (archive: SourceArchive, staged: StagedBundleArtifact) => {
  const starter = archive.entries.find((e) => e.path === "contracts.d.ts");
  if (starter === undefined) return [];
  const text = new TextDecoder().decode(starter.bytes);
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
        createDiagnostic(
          "E_VERIFY_COMPILE",
          "committed contracts.d.ts starter is stale vs generated contracts; regenerate it (capcli verify writes .capcli/worktree/contracts.d.ts) and commit the result",
          "cell",
        ),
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

async function executeFullVerify(
  store: EngineStoreHandle,
  stagingDir: string,
  staged: StagedBundleArtifact,
  artifacts: ExtractedBundleArtifacts,
  compileStage: VerifyStageResult,
  provenViews: Readonly<Record<string, RegistryViewEntry>>,
  viewProofStage: VerifyStageResult,
  inferredRights: Readonly<Record<string, readonly string[]>> | undefined,
  sliceCell?: string,
): Promise<VerifyReport> {
  materializeBundleDirAdapter(stagingDir, staged);
  const bundleDir = `${stagingDir}/${staged.bundle_sha256}`;
  const detStage = await runDeterminismStage(bundleDir, artifacts, storeWorkerOpts(store));
  const resStage = runResourcesStage(store, artifacts);
  const snap = createBackupSnapshot(store, stagingDir);
  const snapStore = openEngineStore(snap.filePath);
  try {
    const viewStage = runViewsIsolationStage(snapStore, provenViews, viewProofStage, artifacts);
    const tailStages = await runSnapshotAndTailStages(store, snapStore, stagingDir, snap.filePath, bundleDir, staged, artifacts, sliceCell);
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
      const emptyStaged = buildBundleMetadata(archive, stagingDir, sources.systemManifest, {}, {}, {}, {}, []);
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
    const report = await executeFullVerify(
      store,
      stagingDir,
      staged,
      artifacts,
      mergedCompileStage,
      provenViews,
      viewProofStage,
      inferred,
      options.sliceCell,
    );
    const fullStages = [astStage, ...report.stages];
    const fullReport = assembleVerifyReportCore(staged, fullStages, inferred);
    writeWorktreeContractsDts(options, staged);
    if (fullReport.ok && options.bundlesDir !== undefined) materializeBundleDirAdapter(options.bundlesDir, staged);
    return fullReport;
  } finally {
    cleanupStagingDirAdapter(stagingDir);
  }
}
