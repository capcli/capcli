import { sha256Bytes, sha256Hex } from "@capcli/engine";
import {
  CapcliDomainError,
  EXIT_CODES,
  type JcsValue,
  type RegistryCellEntry,
  type RegistryViewEntry,
  type ResourceSpec,
  type SourceArchive,
  type StagedBundleArtifact,
  type SystemManifest,
  type VaultRef,
  cmpLex,
  createCapcliError,
  createDiagnostic,
  isPlainObject,
  normalizeArchiveEntriesCore,
} from "@capcli/protocol";
import { materializeBundleDirAdapter, readStagedBundleDirAdapter } from "./bundle-fs.adapter";
import { buildManifestSeedJsonCore, emitRegistryJsonCore } from "./bundle-seed.core";
import { bundleCellWorkersAdapter, loadStagedExportsAdapter } from "./bundler.adapter";
import { assembleStagedBundleCore, emitContractsDtsCore } from "./contracts-dts.core";
import { checkSliceBoundaryCore } from "./graph-checks.core";
import { toRegistryCell } from "./registry-mapper.core";
import { resolveRepoPackagesDirAdapter, stageSourceArchiveAdapter } from "./staging.adapter";
import type { CellModuleDescriptor, ExtractedBundleArtifacts, StagedCellModuleEntry, StagedSourceTexts } from "./verify.types";

interface LoadedCellDescriptor extends CellModuleDescriptor {
  readonly filePath: string;
}

const isLoadedCellDescriptor = (v: JcsValue): v is Readonly<Record<string, JcsValue>> & LoadedCellDescriptor =>
  isPlainObject(v) && typeof v["filePath"] === "string" && isPlainObject(v["manifest"]) && Array.isArray(v["fixtures"]);

const parseLoadedCells = (rawCells: Readonly<Record<string, JcsValue>>): Readonly<Record<string, LoadedCellDescriptor>> => {
  const cells: Record<string, LoadedCellDescriptor> = {};
  for (const [id, raw] of Object.entries(rawCells)) {
    if (!isLoadedCellDescriptor(raw)) throw createCapcliError("E_VERIFY_COMPILE", `cell ${id}: invalid staged descriptor`, "cell");
    cells[id] = raw;
  }
  return cells;
};

export function stageArchiveToDir(archive: SourceArchive): string {
  return stageSourceArchiveAdapter(normalizeArchiveEntriesCore(archive.entries), resolveRepoPackagesDirAdapter());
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
  const firstError = Object.entries(loaded.errors).sort(([a], [b]) => cmpLex(a, b))[0];
  if (firstError !== undefined) throw createCapcliError("E_VERIFY_COMPILE", `${firstError[0]}: ${firstError[1]}`, "cell");
  const entryPaths: Record<string, string> = {};
  for (const [id, descriptor] of Object.entries(parseLoadedCells(loaded.rawCells))) entryPaths[id] = descriptor.filePath;
  const bundled = bundleCellWorkersAdapter(stagingDir, entryPaths);
  const sourceTextByPath = new Map<string, string>(Object.values(sources.cellSources).map((s) => [s.filePath, s.sourceText]));
  const cellModules: Record<string, StagedCellModuleEntry> = {};
  const registryCells: Record<string, RegistryCellEntry> = {};
  for (const [id, descriptor] of Object.entries(parseLoadedCells(loaded.rawCells))) {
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
  systemManifest: SystemManifest,
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, RegistryViewEntry>>,
  resources: Readonly<Record<string, ResourceSpec>>,
  cellJsFiles: Readonly<Record<string, Uint8Array>>,
  vaultRefs: readonly VaultRef[],
): StagedBundleArtifact {
  const bundleSha = sha256Hex(buildManifestSeedJsonCore(archive, systemManifest, cells, views, resources, sha256Bytes));
  const registry = emitRegistryJsonCore(bundleSha, systemManifest, cells, views, resources);
  return assembleStagedBundleCore(bundleSha, bundleDir, registry, emitContractsDtsCore(registry), cellJsFiles, vaultRefs);
}
