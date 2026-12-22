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
import { materializeBundleDirAdapter, readStagedBundleDirAdapter } from "./bundle-fs.adapter.js";
import { buildManifestSeedJsonCore, emitRegistryJsonCore } from "./bundle-seed.core.js";
import { bundleCellWorkersAdapter, loadStagedExportsAdapter } from "./bundler.adapter.js";
import { assembleStagedBundleCore, emitContractsDtsCore } from "./contracts-dts.core.js";
import { toRegistryCell } from "./registry-mapper.core.js";
import { resolveRepoPackagesDirAdapter, stageSourceArchiveAdapter } from "./staging.adapter.js";
import type { CellModuleDescriptor, ExtractedBundleArtifacts, StagedCellModuleEntry, StagedSourceTexts } from "./verify.types.js";

interface LoadedCellDescriptor extends CellModuleDescriptor {
  readonly filePath: string;
}

const isLoadedCellDescriptor = (v: JcsValue): v is Readonly<Record<string, JcsValue>> & LoadedCellDescriptor => {
  if (!isPlainObject(v) || typeof v["filePath"] !== "string" || !Array.isArray(v["fixtures"])) return false;
  const manifest = v["manifest"];
  return isPlainObject(manifest) && typeof manifest["id"] === "string" && manifest["id"].length > 0;
};

const relativeToStaging = (stagingDir: string, filePath: string): string =>
  filePath.startsWith(`${stagingDir}/`) ? filePath.slice(stagingDir.length + 1) : filePath;

const parseLoadedCells = (rawCells: readonly JcsValue[], stagingDir: string): Readonly<Record<string, LoadedCellDescriptor>> => {
  const cells: Record<string, LoadedCellDescriptor> = {};
  for (const raw of rawCells) {
    if (!isLoadedCellDescriptor(raw)) throw createCapcliError("E_VERIFY_COMPILE", "invalid staged cell descriptor", "cell");
    const id = raw.manifest.id;
    const existing = cells[id];
    if (existing !== undefined) {
      throw createCapcliError(
        "E_VERIFY_COMPILE",
        `duplicate cell definition for ${id}: ${relativeToStaging(stagingDir, existing.filePath)} and ${relativeToStaging(stagingDir, raw.filePath)}`,
        "cell",
      );
    }
    cells[id] = raw;
  }
  return cells;
};

const isResourceSpecValue = (o: object): o is ResourceSpec =>
  Object.hasOwn(o, "id") && Object.hasOwn(o, "http") && Object.hasOwn(o, "operations") && Object.hasOwn(o, "vault_refs");

interface LoadedResourceDescriptor {
  readonly spec: ResourceSpec;
  readonly filePath: string;
}

const isLoadedResourceDescriptor = (v: JcsValue): v is Readonly<Record<string, JcsValue>> & LoadedResourceDescriptor => {
  if (!isPlainObject(v) || typeof v["filePath"] !== "string") return false;
  const spec = v["spec"];
  return isPlainObject(spec) && isResourceSpecValue(spec) && typeof spec.id === "string" && spec.id.length > 0;
};

const parseLoadedResources = (rawResources: readonly JcsValue[], stagingDir: string): Readonly<Record<string, ResourceSpec>> => {
  const resources: Record<string, ResourceSpec> = {};
  const pathById: Record<string, string> = {};
  for (const raw of rawResources) {
    if (!isLoadedResourceDescriptor(raw))
      throw createCapcliError(
        "E_VERIFY_COMPILE",
        `invalid staged resource descriptor: ${isPlainObject(raw) && typeof raw["filePath"] === "string" ? relativeToStaging(stagingDir, raw["filePath"]) : "unknown path"}`,
        "cell",
      );
    const existingPath = pathById[raw.spec.id];
    if (existingPath !== undefined) {
      throw createCapcliError(
        "E_VERIFY_COMPILE",
        `duplicate resource definition for ${raw.spec.id}: ${relativeToStaging(stagingDir, existingPath)} and ${relativeToStaging(stagingDir, raw.filePath)}`,
        "cell",
      );
    }
    pathById[raw.spec.id] = raw.filePath;
    resources[raw.spec.id] = raw.spec;
  }
  return resources;
};

const entryPathsFor = (loadedCells: Readonly<Record<string, LoadedCellDescriptor>>, slice: string | undefined): Record<string, string> => {
  const entryPaths: Record<string, string> = {};
  for (const [id, descriptor] of Object.entries(loadedCells)) {
    if (slice === undefined || id === slice) entryPaths[id] = descriptor.filePath;
  }
  return entryPaths;
};

const buildCellModules = (
  loadedCells: Readonly<Record<string, LoadedCellDescriptor>>,
  slice: string | undefined,
  sourceTextByPath: ReadonlyMap<string, string>,
  bundled: Readonly<Record<string, Uint8Array>>,
): { readonly cellModules: Record<string, StagedCellModuleEntry>; readonly registryCells: Record<string, RegistryCellEntry> } => {
  const cellModules: Record<string, StagedCellModuleEntry> = {};
  const registryCells: Record<string, RegistryCellEntry> = {};
  for (const [id, descriptor] of Object.entries(loadedCells)) {
    const module = { manifest: descriptor.manifest, fixtures: descriptor.fixtures };
    registryCells[id] = toRegistryCell(module);
    if (slice !== undefined && id !== slice) continue;
    cellModules[id] = {
      filePath: descriptor.filePath,
      sourceText: sourceTextByPath.get(descriptor.filePath) ?? "",
      workerJsBytes: bundled[id] ?? new Uint8Array(),
      module,
    };
  }
  return { cellModules, registryCells };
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
  const loaded = await loadStagedExportsAdapter(stagingDir, cellFilePaths, resourceFilePaths);
  const firstError = Object.entries(loaded.errors).sort(([a], [b]) => cmpLex(a, b))[0];
  if (firstError !== undefined) throw createCapcliError("E_VERIFY_COMPILE", `${firstError[0]}: ${firstError[1]}`, "cell");
  const loadedCells = parseLoadedCells(loaded.rawCells, stagingDir);
  const loadedResources = parseLoadedResources(loaded.rawResources, stagingDir);
  const slice = sliceCell !== undefined && sliceCell.length > 0 ? sliceCell : undefined;
  if (slice !== undefined && !Object.hasOwn(loadedCells, slice)) {
    throw new CapcliDomainError(
      "VerifySliceError",
      EXIT_CODES.ERROR,
      createDiagnostic("E_VERIFY_SCOPE", `slice ${slice} not found`, "caller"),
    );
  }
  const bundled = bundleCellWorkersAdapter(stagingDir, entryPathsFor(loadedCells, slice));
  const sourceTextByPath = new Map<string, string>(Object.values(sources.cellSources).map((s) => [s.filePath, s.sourceText]));
  const { cellModules, registryCells } = buildCellModules(loadedCells, slice, sourceTextByPath, bundled);
  return {
    systemManifest: sources.systemManifest,
    libFileLocs: sources.libFileLocs,
    cellModules,
    registryCells,
    views: Object.fromEntries(sources.views.map((v) => [v.id, v])),
    resources: loadedResources,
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
