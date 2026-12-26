import { initRuntimeMeta, openEngineStore, readInstanceConfig, readRuntimeMeta } from "@capcli/engine";
import { ensureVaultKeyFile } from "@capcli/io-server";
import {
  DiagCode,
  type Diagnostic,
  type StagedBundleArtifact,
  createDiagnostic,
  findDiagnosticCode,
  fromEntries,
  objectEntries,
} from "@capcli/protocol";
import { runScenarioBundle } from "./bundler.wire.js";
import { commitStagedBundleCutover } from "./cutover.wire.js";
import type { GovernanceStore } from "./engine-store.wire.js";
import type { ExtractedBundleArtifacts, ScenarioHarnessArtifacts } from "./verify.types.js";

export function buildScenarioStorePath(
  stagingDir: string,
  snapStore: GovernanceStore,
  staged: StagedBundleArtifact,
  nowMs: number,
): string {
  const scenarioPath = `${stagingDir}/scenario.db`;
  // The scenario store is ephemeral and carries the copied instance config;
  // under aes256gcm its derived state dir (stagingDir) needs a vault key or
  // every vault resolve in dispatch rejects E_MISSING_SECRET. Provision an
  // ephemeral key like init does; no real vault files or key are copied in.
  if (readInstanceConfig(snapStore).vault.backend === "aes256gcm") ensureVaultKeyFile(stagingDir);
  const meta = readRuntimeMeta(snapStore);
  const scenarioStore = openEngineStore({ dbPath: scenarioPath, policy: { kind: "bootstrap" } });
  try {
    initRuntimeMeta(scenarioStore, meta.instance_id, meta.instance_config_json);
    commitStagedBundleCutover({ store: scenarioStore, staged, expectedBaseSha: null, cellUpgrades: [], signalUpgrades: [], nowMs });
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
    externalViews: artifacts.externalViews,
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
  const outcomes = await runScenarioBundle({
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
