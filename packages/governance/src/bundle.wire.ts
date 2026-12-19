import { join } from "node:path";
import { sha256BytesAdapter } from "@capcli/engine";
import {
  CapcliDomainError,
  EXIT_CODES,
  type RegistryCellEntry,
  type RegistryViewEntry,
  type ResourceSpec,
  type SourceArchive,
  type StagedBundleArtifact,
  type VaultRef,
  createCapcliError,
  createDiagnostic,
  normalizeArchiveEntriesCore,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/sdk";
import { materializeBundleDirAdapter, readStagedBundleDirAdapter } from "./bundle-fs.adapter";
import { buildManifestSeedJsonCore, emitRegistryJsonCore } from "./bundle-seed.core";
import { bundleCellWorkersAdapter, loadStagedExportsAdapter } from "./bundler.adapter";
import { assembleStagedBundleCore, emitContractsDtsCore } from "./contracts-dts.core";
import { checkSliceBoundaryCore } from "./graph-checks.core";
import { toRegistryCell } from "./registry-mapper.core";
import { stageSourceArchiveAdapter } from "./staging.adapter";
import type { ExtractedBundleArtifacts, StagedCellModuleEntry, StagedSourceTexts } from "./verify.types";

export function stageArchiveToDir(archive: SourceArchive): string {
  const repoPackagesDir = join(import.meta.dir, "../../..", "packages");
  return stageSourceArchiveAdapter(normalizeArchiveEntriesCore(archive.entries), repoPackagesDir);
}

export function loadStagedBundle(bundlesDir: string, bundleSha: string): StagedBundleArtifact {
  return readStagedBundleDirAdapter(bundlesDir, bundleSha);
}

export function materializeStagedBundle(bundlesDir: string, staged: StagedBundleArtifact): void {
  materializeBundleDirAdapter(bundlesDir, staged);
}

export async function loadAndBundleArtifacts(
  stagingDir: string,
  sources: StagedSourceTexts,
  sliceCell?: string,
): Promise<ExtractedBundleArtifacts> {
  const cellFilePaths = Object.values(sources.cellSources).map((s) => s.filePath);
  const resourceFilePaths = Object.values(sources.resourceSources).map((s) => s.filePath);
  const sliceDiags = checkSliceBoundaryCore([...cellFilePaths, ...resourceFilePaths], sliceCell);
  if (sliceDiags.length > 0) {
    throw new CapcliDomainError(
      "VerifySliceError",
      EXIT_CODES.ERROR,
      sliceDiags[0] ?? createDiagnostic("E_VERIFY_SCOPE", "slice boundary violation", "caller"),
    );
  }
  const loaded = await loadStagedExportsAdapter(stagingDir, cellFilePaths, resourceFilePaths);
  const firstError = Object.entries(loaded.errors).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))[0];
  if (firstError !== undefined) throw createCapcliError("E_VERIFY_COMPILE", `${firstError[0]}: ${firstError[1]}`, "cell");
  const entryPaths: Record<string, string> = {};
  for (const [id, descriptor] of Object.entries(loaded.cells)) entryPaths[id] = descriptor.filePath;
  const bundled = bundleCellWorkersAdapter(stagingDir, entryPaths);
  const sourceTextByPath = new Map<string, string>(Object.values(sources.cellSources).map((s) => [s.filePath, s.sourceText]));
  const cellModules: Record<string, StagedCellModuleEntry> = {};
  const registryCells: Record<string, RegistryCellEntry> = {};
  for (const [id, descriptor] of Object.entries(loaded.cells)) {
    cellModules[id] = {
      filePath: descriptor.filePath,
      sourceText: sourceTextByPath.get(descriptor.filePath) ?? "",
      workerJsBytes: bundled[id] ?? new Uint8Array(),
      module: { manifest: descriptor.manifest, fixtures: descriptor.fixtures },
    };
    registryCells[id] = toRegistryCell(cellModules[id].module);
  }
  return {
    systemManifest: sources.systemManifest,
    libFileLocs: sources.libFileLocs,
    cellModules,
    registryCells,
    views: Object.fromEntries(sources.views.map((v) => [v.id, v])),
    resources: loaded.resources,
    scenarioFiles: Object.values(sources.scenarioSources).map((s) => s.filePath),
  };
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
  const bundleSha = sha256Hex(buildManifestSeedJsonCore(archive, cells, views, resources, sha256BytesAdapter));
  const registry = emitRegistryJsonCore(bundleSha, cells, views, resources);
  return assembleStagedBundleCore(bundleSha, bundleDir, registry, emitContractsDtsCore(registry), cellJsFiles, vaultRefs);
}
