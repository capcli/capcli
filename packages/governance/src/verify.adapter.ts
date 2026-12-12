import type { EngineStoreHandle } from "@capcli/engine";
import { UnimplementedError } from "@capcli/protocol";
import type { ExtractedBundleArtifacts, SourceArchive, StagedBundleArtifact } from "./verify.types";

export function nowMsGovAdapter(): number {
  return Date.now();
}

export function resolveTsLibDirAdapter(): string {
  throw new UnimplementedError("verify.resolveTsLibDir");
}

export function stageSourceArchiveAdapter(_archive: SourceArchive): string {
  throw new UnimplementedError("governance.stageArchive");
}

export function cleanupStagingDirAdapter(_stagingDir: string): void {
  throw new UnimplementedError("governance.cleanupStagingDir");
}

export function extractStagedArtifactsAdapter(_stagingDir: string, _sliceCell?: string): ExtractedBundleArtifacts {
  throw new UnimplementedError("verify.extractStagedArtifacts");
}

export function materializeBundleDirAdapter(_bundlesDir: string, _staged: StagedBundleArtifact): void {
  throw new UnimplementedError("governance.materializeBundleDir");
}

export function readStagedBundleDirAdapter(_bundlesDir: string, _bundleSha: string): StagedBundleArtifact {
  throw new UnimplementedError("governance.readStagedBundleDir");
}

export function writeWorktreeContractsDtsAdapter(_worktreeDir: string, _contractsDts: string): void {
  throw new UnimplementedError("governance.writeWorktreeContractsDts");
}

export function readSnapshotPendingRowsAdapter(_snapStore: EngineStoreHandle): readonly {
  readonly cellType: string;
  readonly partitionKey: string;
  readonly schemaVer: number;
  readonly jsonState: string;
}[] {
  throw new UnimplementedError("verify.readSnapshotPendingRows");
}
