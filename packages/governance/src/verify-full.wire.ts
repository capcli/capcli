import { createBackupSnapshot, loadExecutionContext, openEngineStore } from "@capcli/engine";
import type { StagedBundleArtifact, VerifyReport, VerifyStageResult } from "@capcli/protocol";
import { join, nowMs } from "@capcli/runtime";
import { materializeBundleDir } from "./bundle-fs.wire.js";
import { runDeterminismStage } from "./determinism.wire.js";
import type { GovernanceStore } from "./engine-store.wire.js";
import type { ProvenViewEntry } from "./sql-ast.types.js";
import { assembleVerifyReportCore } from "./verify-report.core.js";
import { runResourcesStage, runSnapshotAndTailStages } from "./verify-tail.wire.js";
import { runViewsIsolationStage } from "./verify-views.wire.js";
import type { ExtractedBundleArtifacts } from "./verify.types.js";

interface FullVerifyInput {
  readonly store: GovernanceStore;
  readonly stagingDir: string;
  readonly staged: StagedBundleArtifact;
  readonly artifacts: ExtractedBundleArtifacts;
  readonly compileStage: VerifyStageResult;
  readonly provenViews: Readonly<Record<string, ProvenViewEntry>>;
  readonly viewProofStage: VerifyStageResult;
  readonly inferredRights: Readonly<Record<string, readonly string[]>> | undefined;
  readonly sliceCell?: string | undefined;
}

/** Full (non-fast) verify tail: determinism, resources, snapshot, views, scenarios. */
export async function executeFullVerify(input: FullVerifyInput): Promise<VerifyReport> {
  const { store, stagingDir, staged, artifacts, compileStage, provenViews, viewProofStage, inferredRights, sliceCell } = input;
  materializeBundleDir(stagingDir, staged);
  const bundleDir = join(stagingDir, staged.bundle_sha256);
  const detStage = await runDeterminismStage(bundleDir, artifacts, nowMs(), loadExecutionContext(store).workerOpts());
  const resStage = runResourcesStage(store, artifacts, nowMs());
  const snap = createBackupSnapshot(store, stagingDir, nowMs());
  const snapStore = openEngineStore({ dbPath: snap.file_path, policy: { kind: "bootstrap" } });
  try {
    const viewStage = runViewsIsolationStage(snapStore, provenViews, viewProofStage, artifacts, nowMs());
    const tailStages = await runSnapshotAndTailStages(
      { store, snapStore, stagingDir, snapPath: snap.file_path, bundleDir, staged, artifacts, sliceCell },
      nowMs(),
    );
    return assembleVerifyReportCore(staged, [compileStage, detStage, resStage, viewStage, ...tailStages], inferredRights);
  } finally {
    snapStore.close();
  }
}
