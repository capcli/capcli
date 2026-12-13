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
} from "@capcli/contracts";
import { createBackupSnapshot, openEngineStore } from "@capcli/engine";
import { buildBundleMetadata, stageArchiveToDir } from "./bundle.wire";
import { validateResourceSpecCore } from "./openapi.core";
import {
  cleanupStagingDirAdapter,
  extractStagedArtifactsAdapter,
  materializeBundleDirAdapter,
  nowMsGovAdapter,
  writeWorktreeContractsDtsAdapter,
} from "./verify.adapter";
import { assembleVerifyReportCore } from "./verify.core";
import type { ExtractedBundleArtifacts } from "./verify.types";
import { runCompileStage, runDeterminismStage, runSnapshotAndTailStages, runViewsStage } from "./verify.wire";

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
  inferredRights: Readonly<Record<string, readonly string[]>> | undefined,
): Promise<VerifyReport> {
  const detStage = await runDeterminismStage(stagingDir, artifacts);
  const resStage = runResourcesStage(artifacts);
  const snap = createBackupSnapshot(store, stagingDir);
  const snapStore = openEngineStore(snap.filePath);
  let viewStage: VerifyStageResult;
  try {
    viewStage = runViewsStage(snapStore, artifacts);
  } finally {
    snapStore.close();
  }
  const tailStages = await runSnapshotAndTailStages(store, stagingDir, snap.filePath, staged, artifacts);
  return assembleVerifyReportCore(staged, [compileStage, detStage, resStage, viewStage, ...tailStages], inferredRights);
}

export async function verifySystemArchive(store: EngineStoreHandle, archive: SourceArchive, options: VerifyOptions): Promise<VerifyReport> {
  const stagingDir = stageArchiveToDir(archive);
  try {
    const artifacts = extractStagedArtifactsAdapter(stagingDir, options.sliceCell);
    const compiled = runCompileStage(stagingDir, artifacts, options);
    const viewEntries: Record<string, RegistryViewEntry> = {};
    for (const [viewId, viewSpec] of Object.entries(artifacts.views)) viewEntries[viewId] = viewSpec.entry;
    const staged = buildBundleMetadata(
      archive,
      stagingDir,
      artifacts.registryCells,
      viewEntries,
      artifacts.resources,
      artifacts.cellJsFiles,
      artifacts.vaultRefs,
    );
    const inferred = options.inferRights ? compiled.inferredRights : undefined;
    if (!compiled.stage.ok) return assembleVerifyReportCore(staged, [compiled.stage], inferred);
    if (options.contractsOnly) {
      if (options.worktreeDir !== undefined) writeWorktreeContractsDtsAdapter(options.worktreeDir, staged.contracts_dts);
      return assembleVerifyReportCore(staged, [compiled.stage], inferred);
    }
    if (options.fast) return assembleVerifyReportCore(staged, [compiled.stage, runViewsStage(null, artifacts)], inferred);
    const report = await executeFullVerify(store, stagingDir, staged, artifacts, compiled.stage, inferred);
    if (report.ok && options.bundlesDir !== undefined) materializeBundleDirAdapter(options.bundlesDir, staged);
    return report;
  } finally {
    cleanupStagingDirAdapter(stagingDir);
  }
}
