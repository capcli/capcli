import { type EngineStoreHandle, type ScenarioHarness, UnimplementedError } from "@capcli/contracts";
import type { ExtractedBundleArtifacts } from "./verify.types";

export function createScenarioHarnessCore(
  _store: EngineStoreHandle,
  _stagingDir: string,
  _artifacts: ExtractedBundleArtifacts,
  _scopeKey: string,
  _startMs: number,
): ScenarioHarness {
  throw new UnimplementedError("governance.createScenarioHarness");
}
