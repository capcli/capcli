import {
  type EngineStore,
  createBackupSnapshot,
  governanceSnapshotWorkerOpts,
  initRuntimeMeta,
  openEngineStore,
  readRuntimeMeta,
  withReadonlyViewDb,
} from "@capcli/engine";
import type { StagedBundleArtifact, VerifyReport, VerifyStageResult } from "@capcli/protocol";
import { joinPath, nowMs } from "@capcli/runtime";
import { materializeBundleDir } from "./bundle-fs.wire.js";
import { runDeterminismStage } from "./determinism.wire.js";
import type { ProvenViewEntry } from "./sql-ast.types.js";
import { assembleVerifyReportCore } from "./verify-report.core.js";
import { runResourcesStage, runSnapshotAndTailStages } from "./verify-tail.wire.js";
import { runViewsIsolationStage } from "./verify-views.wire.js";
import type { ExtractedBundleArtifacts } from "./verify.types.js";

interface FullVerifyInput {
  readonly store: EngineStore;
  readonly stagingDir: string;
  readonly staged: StagedBundleArtifact;
  readonly artifacts: ExtractedBundleArtifacts;
  readonly compileStage: VerifyStageResult;
  readonly provenViews: Readonly<Record<string, ProvenViewEntry>>;
  readonly viewProofStage: VerifyStageResult;
  readonly inferredRights: Readonly<Record<string, readonly string[]>> | undefined;
  readonly sliceCell?: string | undefined;
}

interface VerifySnapshot {
  readonly snapStore: EngineStore;
  readonly snapPath: string;
  readonly liveCopy: boolean;
}

interface LiveEmptinessRow {
  readonly cells: number;
  readonly signals: number;
  readonly bundles: number;
  readonly active_bundle_sha: string | null;
}

const liveDbIsEmpty = (store: EngineStore): boolean => {
  const row = withReadonlyViewDb(store, (db) =>
    db.get<LiveEmptinessRow>(
      "SELECT (SELECT COUNT(*) FROM cells) AS cells, (SELECT COUNT(*) FROM signals) AS signals, (SELECT COUNT(*) FROM applied_bundles) AS bundles, (SELECT active_bundle_sha FROM runtime_meta WHERE id = 1) AS active_bundle_sha",
    ),
  );
  return row !== null && row.cells === 0 && row.signals === 0 && row.bundles === 0 && row.active_bundle_sha === null;
};

export function openVerifySnapshot(store: EngineStore, stagingDir: string, snapshotNowMs: number): VerifySnapshot {
  if (!liveDbIsEmpty(store)) {
    const snap = createBackupSnapshot(store, stagingDir, snapshotNowMs);
    return { snapStore: openEngineStore(snap.file_path, { kind: "bootstrap" }), snapPath: snap.file_path, liveCopy: true };
  }
  const snapPath = joinPath(stagingDir, "verify-snapshot.db");
  const snapStore = openEngineStore(snapPath, { kind: "bootstrap" });
  try {
    const meta = readRuntimeMeta(store);
    initRuntimeMeta(snapStore, meta.instance_id, meta.instance_config_json);
    if (store.caches.mirrorFenced()) snapStore.caches.markMirrorFenced();
  } catch (err) {
    snapStore.close();
    throw err;
  }
  return { snapStore, snapPath, liveCopy: false };
}

export async function executeFullVerify(input: FullVerifyInput): Promise<VerifyReport> {
  const { store, stagingDir, staged, artifacts, compileStage, provenViews, viewProofStage, inferredRights, sliceCell } = input;
  materializeBundleDir(stagingDir, staged);
  const bundleDir = joinPath(stagingDir, staged.bundle_sha256);
  const workerOpts = governanceSnapshotWorkerOpts(store);
  const detStage = await runDeterminismStage(bundleDir, artifacts, nowMs(), workerOpts);
  const resStage = runResourcesStage(store, artifacts, nowMs());
  const { snapStore, snapPath } = openVerifySnapshot(store, stagingDir, nowMs());
  try {
    const viewStage = runViewsIsolationStage(snapStore, provenViews, viewProofStage, artifacts, nowMs());
    const tailStages = await runSnapshotAndTailStages(
      { store, snapStore, stagingDir, snapPath, bundleDir, staged, artifacts, sliceCell },
      nowMs(),
    );
    return assembleVerifyReportCore(staged, [compileStage, detStage, resStage, viewStage, ...tailStages], inferredRights);
  } finally {
    snapStore.close();
  }
}
