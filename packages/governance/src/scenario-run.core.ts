import type { EngineStoreHandle } from "@capcli/engine";
import { type ScenarioHarness, UnimplementedError } from "@capcli/protocol";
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
