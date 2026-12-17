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
  createCapcliError,
} from "@capcli/protocol";

export function normalizeArchivePathsCore(archive: SourceArchive): SourceArchive {
  const entries = archive.entries.map((entry) => {
    if (entry.path.includes("\0") || entry.path.includes("\\") || entry.path.startsWith("/")) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe archive path ${entry.path}`, "caller");
    }
    const clean = entry.path.replace(/^\.\//, "");
    const segments = clean.split("/");
    if (clean.length === 0 || segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid archive path ${entry.path}`, "caller");
    }
    return { path: clean, bytes: entry.bytes };
  });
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

export function parseRegistryJsonCore(_rawJson: string): RegistryJson {
  throw new UnimplementedError("governance.parseRegistryJson");
}

export function checkSliceBoundaryCore(_filePaths: readonly string[], _sliceCell?: string): readonly Diagnostic[] {
  throw new UnimplementedError("governance.checkSliceBoundary");
}
