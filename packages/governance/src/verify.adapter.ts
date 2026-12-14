import { type SourceArchive, type StagedBundleArtifact, UnimplementedError } from "@capcli/protocol";
import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types";

export function nowMsGovAdapter(): number {
  return Date.now();
}

export function newGovUuidAdapter(): string {
  return crypto.randomUUID();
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

export function readStagedSourceTextsAdapter(_stagingDir: string, _sliceCell?: string): StagedSourceTexts {
  throw new UnimplementedError("verify.readStagedSourceTexts");
}

export function loadBundledArtifactsAdapter(
  _stagingDir: string,
  _sources: StagedSourceTexts,
  _sliceCell?: string,
): ExtractedBundleArtifacts {
  throw new UnimplementedError("verify.loadBundledArtifacts");
}

export function materializeBundleDirAdapter(_bundlesDir: string, _staged: StagedBundleArtifact): void {
  throw new UnimplementedError("governance.materializeBundleDir");
}

export function readStagedBundleDirAdapter(_bundlesDir: string, _bundleSha: string): StagedBundleArtifact {
  throw new UnimplementedError("governance.readStagedBundleDir");
}

export function writeContractsDtsAdapter(_destFile: string, _contractsDts: string): void {
  throw new UnimplementedError("governance.writeContractsDts");
}

export function promotePublicSdkContractsAdapter(_bundlesDir: string, _contractsDts: string): void {
  throw new UnimplementedError("governance.promotePublicSdkContracts");
}

export function cloneSnapshotFileAdapter(_srcPath: string, _destDir: string, _label: string): string {
  throw new UnimplementedError("governance.cloneSnapshotFile");
}
