import { commitCutoverFullAtomic, compressBundleCells, initRuntimeMeta, openEngineStore, readRuntimeMeta } from "@capcli/engine";
import {
  DiagCode,
  type Diagnostic,
  type EngineStoreHandle,
  type FullCutoverCommitInput,
  type StagedBundleArtifact,
  canonicalizeJcs,
  createDiagnostic,
  findDiagnosticCode,
  fromEntries,
  objectEntries,
} from "@capcli/protocol";
import { runScenarioBundleAdapter } from "./bundler.adapter.js";
import type { ExtractedBundleArtifacts, ScenarioHarnessArtifacts } from "./verify.types.js";

export function commitStagedBundleCutover(input: {
  readonly store: EngineStoreHandle;
  readonly staged: StagedBundleArtifact;
  readonly expected_base_sha: string | null;
  readonly cell_upgrades: FullCutoverCommitInput["cell_upgrades"];
  readonly signal_upgrades: FullCutoverCommitInput["signal_upgrades"];
  readonly now: number;
}): void {
  const { store, staged, expected_base_sha, cell_upgrades, signal_upgrades, now } = input;
  commitCutoverFullAtomic(store, {
    bundle: {
      bundle_sha256: staged.bundle_sha256,
      registry_json: canonicalizeJcs(staged.registry),
      contracts_dts: staged.contracts_dts,
      artifacts_zst: compressBundleCells(staged.cell_js_files),
    },
    expected_base_sha,
    cell_upgrades,
    signal_upgrades,
    cell_indexes: fromEntries(objectEntries(staged.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.indexes])),
    cell_schema_vers: fromEntries(objectEntries(staged.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.schema_ver])),
    max_indexes: staged.registry.limits.max_indexes,
    now_ms: now,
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
    commitStagedBundleCutover({ store: scenarioStore, staged, expected_base_sha: null, cell_upgrades: [], signal_upgrades: [], now });
  } finally {
    scenarioStore.close();
  }
  return scenarioPath;
}

function buildScenarioHarnessArtifacts(artifacts: ExtractedBundleArtifacts): ScenarioHarnessArtifacts {
  const cellManifests = fromEntries(objectEntries(artifacts.cellModules).map(([id, e]) => [id, e.module.manifest]));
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
  const outcomes = await runScenarioBundleAdapter({
    stagingDir,
    bundleDir,
    snapPath,
    scenarioFiles: artifacts.scenarioFiles,
    harnessArtifacts: buildScenarioHarnessArtifacts(artifacts),
    startMs,
  });
  return outcomes
    .filter((o) => !o.ok)
    .map((o) => {
      const label = o.id.split("/").pop() ?? o.id;
      return createDiagnostic({
        code: findDiagnosticCode(o.code) ?? DiagCode.E_VERIFY_SCENARIO,
        remedy: `scenario ${label}: ${o.message}`,
        culprit: "cell",
      });
    });
}
