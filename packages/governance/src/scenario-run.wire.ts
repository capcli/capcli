import { type EngineStoreHandle, openEngineStore } from "@capcli/engine";
import { type Diagnostic, type ScenarioHarness, UnimplementedError } from "@capcli/protocol";
import { nowMsGovAdapter } from "./verify.adapter";
import type { ExtractedBundleArtifacts } from "./verify.types";

function createScenarioHarness(
  _store: EngineStoreHandle,
  _stagingDir: string,
  _artifacts: ExtractedBundleArtifacts,
  _scopeKey: string,
  _startMs: number,
): ScenarioHarness {
  throw new UnimplementedError("governance.createScenarioHarness");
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
