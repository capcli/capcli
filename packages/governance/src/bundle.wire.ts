import {
  CapcliDomainError,
  EXIT_CODES,
  type RegistryCellEntry,
  type RegistryJson,
  type RegistryViewEntry,
  type ResourceSpec,
  type SourceArchive,
  type StagedBundleArtifact,
  type VaultRef,
  createDiagnostic,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/sdk";
import {
  assembleStagedBundleCore,
  buildManifestSeedJsonCore,
  checkSliceBoundaryCore,
  emitContractsDtsCore,
  emitRegistryJsonCore,
  normalizeArchivePathsCore,
  parseRegistryJsonCore,
} from "./contracts.core";
import {
  bundleCellWorkersAdapter,
  loadStagedExportsAdapter,
  materializeBundleDirAdapter,
  readStagedBundleDirAdapter,
  stageSourceArchiveAdapter,
} from "./verify.adapter";
import type { ExtractedBundleArtifacts, StagedCellModuleEntry, StagedSourceTexts } from "./verify.types";

export function stageArchiveToDir(archive: SourceArchive): string {
  return stageSourceArchiveAdapter(normalizeArchivePathsCore(archive));
}

export function parseRegistryJson(rawJson: string): RegistryJson {
  return parseRegistryJsonCore(rawJson);
}

export function loadStagedBundle(bundlesDir: string, bundleSha: string): StagedBundleArtifact {
  return readStagedBundleDirAdapter(bundlesDir, bundleSha);
}

export function materializeStagedBundle(bundlesDir: string, staged: StagedBundleArtifact): void {
  materializeBundleDirAdapter(bundlesDir, staged);
}

export function loadAndBundleArtifacts(stagingDir: string, sources: StagedSourceTexts, sliceCell?: string): ExtractedBundleArtifacts {
  const sliceDiags = checkSliceBoundaryCore(
    [...Object.values(sources.cellSources).map((s) => s.filePath), ...Object.values(sources.resourceSources).map((s) => s.filePath)],
    sliceCell,
  );
  if (sliceDiags.length > 0) {
    throw new CapcliDomainError(
      "VerifySliceError",
      EXIT_CODES.ERROR,
      sliceDiags[0] ?? createDiagnostic("E_VERIFY_SCOPE", "slice boundary violation", "caller"),
    );
  }
  const loaded = loadStagedExportsAdapter(stagingDir, sources);
  const entryPaths = Object.fromEntries(Object.entries(loaded.rawCellModules).map(([id, entry]) => [id, entry.filePath]));
  const bundled = bundleCellWorkersAdapter(entryPaths);
  const cellModules: Record<string, StagedCellModuleEntry> = {};
  for (const [id, entry] of Object.entries(loaded.rawCellModules)) {
    cellModules[id] = { ...entry, workerJsBytes: bundled[id] ?? new Uint8Array() };
  }
  return { ...loaded, cellModules };
}

export function buildBundleMetadata(
  archive: SourceArchive,
  bundleDir: string,
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, RegistryViewEntry>>,
  resources: Readonly<Record<string, ResourceSpec>>,
  cellJsFiles: Readonly<Record<string, Uint8Array>>,
  vaultRefs: readonly VaultRef[],
): StagedBundleArtifact {
  const bundleSha = sha256Hex(buildManifestSeedJsonCore(archive, cells, views, resources));
  const registry = emitRegistryJsonCore(bundleSha, cells, views, resources);
  return assembleStagedBundleCore(bundleSha, bundleDir, registry, emitContractsDtsCore(registry), cellJsFiles, vaultRefs);
}
