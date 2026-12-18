import {
  type Diagnostic,
  type RegistryCellEntry,
  type RegistryJson,
  type RegistryViewEntry,
  type ResourceSpec,
  type SourceArchive,
  type StagedBundleArtifact,
  UnimplementedError,
  type VaultRef,
  assertSafeRelativePath,
} from "@capcli/protocol";

export function normalizeArchivePathsCore(archive: SourceArchive): SourceArchive {
  const entries = archive.entries.map((entry) => ({ path: assertSafeRelativePath(entry.path), bytes: entry.bytes }));
  return { entries: [...entries].sort((a, b) => a.path.localeCompare(b.path)), sliceCell: archive.sliceCell };
}

export function buildManifestSeedJsonCore(
  _archive: SourceArchive,
  _cells: Readonly<Record<string, RegistryCellEntry>>,
  _views: Readonly<Record<string, RegistryViewEntry>>,
  _resources: Readonly<Record<string, ResourceSpec>>,
): string {
  throw new UnimplementedError("governance.buildManifestSeed");
}

export function emitRegistryJsonCore(
  _bundleSha: string,
  _cells: Readonly<Record<string, RegistryCellEntry>>,
  _views: Readonly<Record<string, RegistryViewEntry>>,
  _resources: Readonly<Record<string, ResourceSpec>>,
): RegistryJson {
  throw new UnimplementedError("governance.emitRegistry");
}

export function emitContractsDtsCore(_registry: RegistryJson): string {
  throw new UnimplementedError("governance.emitContractsDts");
}

export function assembleStagedBundleCore(
  _bundleSha: string,
  _bundleDir: string,
  _registry: RegistryJson,
  _contractsDts: string,
  _cellJsFiles: Readonly<Record<string, Uint8Array>>,
  _vaultRefs: readonly VaultRef[],
): StagedBundleArtifact {
  throw new UnimplementedError("governance.assembleBundle");
}

export function checkRefReachabilityCore(_registry: RegistryJson): readonly Diagnostic[] {
  throw new UnimplementedError("governance.checkReachability");
}

export function detectNearDuplicateCellsCore(_registry: RegistryJson): readonly Diagnostic[] {
  throw new UnimplementedError("governance.detectDuplicates");
}

export function checkSliceBoundaryCore(_filePaths: readonly string[], _sliceCell?: string): readonly Diagnostic[] {
  throw new UnimplementedError("governance.checkSliceBoundary");
}
