import { type EngineStore, assertInstanceConfigNoDrift, decodeResourceSpecCore, deriveStateDirFromDbPathCore } from "@capcli/engine";
import { fromEntries, objectEntries, objectValues, utf8Bytes } from "@capcli/protocol";
import type { SourceArchive, StagedBundleArtifact, VerifyOptions, VerifyReport } from "@capcli/protocol";
import { join, nowMs } from "@capcli/runtime";
import { materializeBundleDir, writeContractsDts } from "./bundle-fs.wire.js";
import { buildBundleMetadata, loadAndBundleArtifacts, stageArchiveToDir } from "./bundle.wire.js";
import type { ProvenViewEntry } from "./sql-ast.types.js";
import { cleanupStagingDir, readStagedSourceTexts } from "./staging.wire.js";
import { mergedCompileStageOf, runAstPurityStage, runCompileStage } from "./verify-compile.wire.js";
import { executeFullVerify } from "./verify-full.wire.js";
import { assembleVerifyReportCore } from "./verify-report.core.js";
import { proveWorkspaceViews } from "./verify-views.wire.js";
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
  provenViews: Readonly<Record<string, ProvenViewEntry>>,
): StagedBundleArtifact {
  return buildBundleMetadata({
    archive,
    bundleDir: stagingDir,
    systemManifest: artifacts.systemManifest,
    cells: artifacts.registryCells,
    views: provenViews,
    resources: artifacts.resources,
    externalViews: artifacts.externalViews,
    cellJsFiles: collectBundleFiles(artifacts),
    vaultRefs: objectValues(artifacts.resources).flatMap((r) => r.vault_refs),
  });
}

function writeWorktreeContractsDts(options: VerifyOptions, staged: StagedBundleArtifact): void {
  if (options.worktreeDir !== undefined) writeContractsDts(join(options.worktreeDir, "contracts.d.ts"), staged.contracts_dts);
}

export async function materializeContractsDtsFromArchive(archive: SourceArchive): Promise<string> {
  const stagingDir = stageArchiveToDir(archive);
  try {
    const sources = readStagedSourceTexts(stagingDir);
    const artifacts = await loadAndBundleArtifacts(stagingDir, sources, undefined, decodeResourceSpecCore);
    const { provenViews } = proveWorkspaceViews(artifacts, nowMs());
    const staged = buildStagedBundle(archive, stagingDir, artifacts, provenViews);
    return staged.contracts_dts;
  } finally {
    cleanupStagingDir(stagingDir);
  }
}

export async function verifySystemArchive(store: EngineStore, archive: SourceArchive, options: VerifyOptions): Promise<VerifyReport> {
  assertInstanceConfigNoDrift(store, deriveStateDirFromDbPathCore(store.dbPath));
  const stagingDir = stageArchiveToDir(archive);
  try {
    const sources = readStagedSourceTexts(stagingDir, options.sliceCell);
    const astStage = runAstPurityStage(sources, options, nowMs());
    if (!astStage.ok) {
      const emptyStaged = buildBundleMetadata({
        archive,
        bundleDir: stagingDir,
        systemManifest: sources.systemManifest,
        cells: {},
        views: {},
        resources: {},
        externalViews: {},
        cellJsFiles: {},
        vaultRefs: [],
      });
      return assembleVerifyReportCore(emptyStaged, [astStage]);
    }
    const fullSources = options.sliceCell !== undefined && options.sliceCell.length > 0 ? readStagedSourceTexts(stagingDir) : sources;
    const artifacts = await loadAndBundleArtifacts(stagingDir, fullSources, options.sliceCell, decodeResourceSpecCore);
    const { provenViews, stage: viewProofStage } = proveWorkspaceViews(artifacts, nowMs());
    const staged = buildStagedBundle(archive, stagingDir, artifacts, provenViews);
    if (!viewProofStage.ok) return assembleVerifyReportCore(staged, [astStage, viewProofStage]);
    writeContractsDts(join(stagingDir, ".capcli", "worktree", "contracts.d.ts"), staged.contracts_dts);
    const compiled = runCompileStage(stagingDir, sources, artifacts, options, nowMs());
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
    if (fullReport.ok && options.bundlesDir !== undefined) materializeBundleDir(options.bundlesDir, staged);
    return fullReport;
  } finally {
    cleanupStagingDir(stagingDir);
  }
}
