import { createBackupSnapshot, openEngineStore } from "@capcli/engine";
import {
  CapcliDomainError,
  type EngineStoreHandle,
  type RegistryViewEntry,
  type SourceArchive,
  type StagedBundleArtifact,
  type VerifyOptions,
  type VerifyReport,
  type VerifyStageResult,
  createCapcliError,
} from "@capcli/protocol";
import { buildBundleMetadata, loadAndBundleArtifacts, stageArchiveToDir } from "./bundle.wire";
import { runDeterminismStage } from "./determinism.wire";
import { validateResourceSpecCore } from "./openapi.core";
import {
  cleanupStagingDirAdapter,
  materializeBundleDirAdapter,
  nowMsGovAdapter,
  readStagedSourceTextsAdapter,
  writeContractsDtsAdapter,
} from "./verify.adapter";
import { assembleVerifyReportCore } from "./verify.core";
import type { ExtractedBundleArtifacts } from "./verify.types";
import { proveWorkspaceViews, runAstPurityStage, runCompileStage, runSnapshotAndTailStages, runViewsIsolationStage } from "./verify.wire";

function collectBundleFiles(artifacts: ExtractedBundleArtifacts): Readonly<Record<string, Uint8Array>> {
  const enc = new TextEncoder();
  const cells = Object.entries(artifacts.cellModules).map(([id, entry]) => [`cells/${id}.js`, entry.workerJsBytes] as const);
  const views = Object.entries(artifacts.views).map(([id, v]) => [`views/${id}.sql`, enc.encode(v.sql)] as const);
  return Object.fromEntries([...cells, ...views]);
}

function runResourcesStage(artifacts: ExtractedBundleArtifacts): VerifyStageResult {
  const start = nowMsGovAdapter();
  try {
    for (const res of Object.values(artifacts.resources)) validateResourceSpecCore(res);
    return { stage: "resources", ok: true, duration_ms: nowMsGovAdapter() - start, diagnostics: [] };
  } catch (err) {
    const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_RESOURCE", String(err), "cell").diagnostic;
    return { stage: "resources", ok: false, duration_ms: nowMsGovAdapter() - start, diagnostics: [diag] };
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
): Promise<VerifyReport> {
  const detStage = await runDeterminismStage(stagingDir, artifacts);
  const resStage = runResourcesStage(artifacts);
  const snap = createBackupSnapshot(store, stagingDir);
  const snapStore = openEngineStore(snap.filePath);
  try {
    const viewStage = runViewsIsolationStage(snapStore, provenViews, viewProofStage, artifacts);
    const tailStages = await runSnapshotAndTailStages(store, snapStore, stagingDir, snap.filePath, staged, artifacts);
    return assembleVerifyReportCore(staged, [compileStage, detStage, resStage, viewStage, ...tailStages], inferredRights);
  } finally {
    snapStore.close();
  }
}

export async function verifySystemArchive(store: EngineStoreHandle, archive: SourceArchive, options: VerifyOptions): Promise<VerifyReport> {
  const stagingDir = stageArchiveToDir(archive);
  try {
    const sources = readStagedSourceTextsAdapter(stagingDir, options.sliceCell);
    const astStage = runAstPurityStage(sources, options);
    if (!astStage.ok) {
      const emptyStaged = buildBundleMetadata(archive, stagingDir, {}, {}, {}, {}, []);
      return assembleVerifyReportCore(emptyStaged, [astStage]);
    }
    const artifacts = loadAndBundleArtifacts(stagingDir, sources, options.sliceCell);
    const { provenViews, stage: viewProofStage } = proveWorkspaceViews(artifacts);
    const vaultRefs = Object.values(artifacts.resources).flatMap((r) => r.vault_refs);
    const staged = buildBundleMetadata(
      archive,
      stagingDir,
      artifacts.registryCells,
      provenViews,
      artifacts.resources,
      collectBundleFiles(artifacts),
      vaultRefs,
    );
    writeContractsDtsAdapter(`${stagingDir}/.capcli/worktree/contracts.d.ts`, staged.contracts_dts);
    const compiled = runCompileStage(stagingDir, artifacts, options);
    const mergedCompileStage: VerifyStageResult = {
      stage: "compile_ast",
      ok: astStage.ok && compiled.stage.ok,
      duration_ms: astStage.duration_ms + compiled.stage.duration_ms,
      diagnostics: [...astStage.diagnostics, ...compiled.stage.diagnostics],
    };
    const inferred = options.inferRights ? compiled.inferredRights : undefined;
    if (!mergedCompileStage.ok) return assembleVerifyReportCore(staged, [mergedCompileStage], inferred);
    if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, staged.contracts_dts);
    if (options.contractsOnly) {
      return assembleVerifyReportCore(staged, [mergedCompileStage], inferred);
    }
    if (options.fast) return assembleVerifyReportCore(staged, [mergedCompileStage, viewProofStage], inferred);
    const report = await executeFullVerify(store, stagingDir, staged, artifacts, mergedCompileStage, provenViews, viewProofStage, inferred);
    if (report.ok && options.bundlesDir !== undefined) materializeBundleDirAdapter(options.bundlesDir, staged);
    return report;
  } finally {
    cleanupStagingDirAdapter(stagingDir);
  }
}
