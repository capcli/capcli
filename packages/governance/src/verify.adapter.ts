import type { EngineStoreHandle } from "@capcli/engine";
import { UnimplementedError } from "@capcli/protocol";
import type { ExtractedBundleArtifacts, SourceArchive } from "./verify.types";

export function resolveTsLibDirAdapter(): string {
  throw new UnimplementedError("verify.resolveTsLibDir");
}

export function stageSourceArchiveAdapter(_archive: SourceArchive): string {
  throw new UnimplementedError("governance.stageArchive");
}

export function extractStagedArtifactsAdapter(_stagingDir: string, _sliceCell?: string): ExtractedBundleArtifacts {
  throw new UnimplementedError("verify.extractStagedArtifacts");
}

export function runSnapshotUpcastDryRunAdapter(
  _snapStore: EngineStoreHandle,
  _stagingDir: string,
  _artifacts: ExtractedBundleArtifacts,
): void {
  throw new UnimplementedError("verify.snapshotUpcastDryRun");
}

export function runVerifyScenariosAdapter(_stagingDir: string, _artifacts: ExtractedBundleArtifacts, _nowMs: number): readonly string[] {
  throw new UnimplementedError("verify.runScenarios");
}
