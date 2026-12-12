import { type EngineStoreHandle, openEngineStore } from "@capcli/engine";
import type { Diagnostic, ScenarioHarness } from "@capcli/protocol";
import { createScenarioHarnessCore } from "./scenario-run.core";
import { nowMsGovAdapter } from "./verify.adapter";
import type { ExtractedBundleArtifacts } from "./verify.types";

function createScenarioHarness(
  store: EngineStoreHandle,
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
  scopeKey: string,
  startMs: number,
): ScenarioHarness {
  return createScenarioHarnessCore(store, stagingDir, artifacts, scopeKey, startMs);
}

export async function runBundleScenarios(
  snapPath: string,
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
): Promise<readonly Diagnostic[]> {
  const startMs = nowMsGovAdapter();
  for (const spec of artifacts.scenarios) {
    const store = openEngineStore(snapPath);
    try {
      spec.run(createScenarioHarness(store, stagingDir, artifacts, spec.scopeKey, startMs));
    } finally {
      store.close();
    }
  }
  return [];
}
