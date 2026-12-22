import { commitCutoverFullAtomic, compressBundleCells, initRuntimeMeta, openEngineStore, readRuntimeMeta } from "@capcli/engine";
import {
  type Diagnostic,
  type EngineStoreHandle,
  type FullCutoverCommitInput,
  type StagedBundleArtifact,
  canonicalizeJcs,
  createDiagnostic,
  findDiagnosticCode,
} from "@capcli/protocol";
import { runScenarioBundleAdapter } from "./bundler.adapter.js";
import type { ExtractedBundleArtifacts, ScenarioHarnessArtifacts } from "./verify.types.js";

export function commitStagedBundleCutover(
  store: EngineStoreHandle,
  staged: StagedBundleArtifact,
  expectedBaseSha: string | null,
  cellUpgrades: FullCutoverCommitInput["cellUpgrades"],
  signalUpgrades: FullCutoverCommitInput["signalUpgrades"],
  now: number,
): void {
  commitCutoverFullAtomic(store, {
    bundle: {
      bundle_sha256: staged.bundle_sha256,
      registry_json: canonicalizeJcs(staged.registry),
      contracts_dts: staged.contracts_dts,
      artifacts_zst: compressBundleCells(staged.cell_js_files),
    },
    expectedBaseSha,
    cellUpgrades,
    signalUpgrades,
    cellIndexes: Object.fromEntries(Object.entries(staged.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.indexes])),
    cellSchemaVers: Object.fromEntries(Object.entries(staged.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.schema_ver])),
    maxIndexes: staged.registry.limits.max_indexes,
    nowMs: now,
  });
}

export function buildScenarioStorePath(
  stagingDir: string,
  snapStore: EngineStoreHandle,
  staged: StagedBundleArtifact,
  now: number,
): string {
  const scenarioPath = `${stagingDir}/scenario.db`;
  const meta = readRuntimeMeta(snapStore);
  const scenarioStore = openEngineStore(scenarioPath);
  try {
    initRuntimeMeta(scenarioStore, meta.instance_id, meta.instance_config_json);
    commitStagedBundleCutover(scenarioStore, staged, null, [], [], now);
  } finally {
    scenarioStore.close();
  }
  return scenarioPath;
}

function buildScenarioHarnessArtifacts(artifacts: ExtractedBundleArtifacts): ScenarioHarnessArtifacts {
  const cellManifests = Object.fromEntries(Object.entries(artifacts.cellModules).map(([id, e]) => [id, e.module.manifest]));
  return {
    systemManifest: artifacts.systemManifest,
    registryCells: artifacts.registryCells,
    views: artifacts.views,
    resources: artifacts.resources,
    cellManifests,
  };
}

export async function runBundleScenarios(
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
