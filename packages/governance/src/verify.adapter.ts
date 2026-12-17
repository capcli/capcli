import { type SourceArchive, type StagedBundleArtifact, UnimplementedError } from "@capcli/protocol";
import type { ExtractedBundleArtifacts, StagedCellModuleEntry, StagedSourceTexts } from "./verify.types";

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

export function readDirectoryTsFilesAdapter(_dirPath: string): Readonly<Record<string, string>> {
  throw new UnimplementedError("verify.readDirectoryTsFiles");
}

export function readTsLibFilesAdapter(_tsLibDir: string): Readonly<Record<string, string>> {
  throw new UnimplementedError("verify.readTsLibFiles");
}

export function readStagedSourceTextsAdapter(_stagingDir: string, _sliceCell?: string): StagedSourceTexts {
  throw new UnimplementedError("verify.readStagedSourceTexts");
}

export function bundleCellWorkersAdapter(_entryPaths: Readonly<Record<string, string>>): Readonly<Record<string, Uint8Array>> {
  throw new UnimplementedError("verify.bundleCellWorkers");
}

export function loadStagedExportsAdapter(
  _stagingDir: string,
  _sources: StagedSourceTexts,
): Omit<ExtractedBundleArtifacts, "cellModules"> & {
  readonly rawCellModules: Readonly<Record<string, Omit<StagedCellModuleEntry, "workerJsBytes">>>;
} {
  throw new UnimplementedError("verify.loadStagedExports");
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
