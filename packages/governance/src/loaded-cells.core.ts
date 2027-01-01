import {
  DiagCode,
  type ExternalViewSpec,
  type JcsValue,
  type RegistryCellEntry,
  type ResourceSpec,
  createCapcliError,
  decodeCellFixturesCore,
  decodeCellManifestCore,
  decodeExternalViewSpecCore,
  decodeStruct,
  errorMessageOfCore,
  isJcsObject,
  objectEntries,
  registeredViewKeyCore,
} from "@capcli/protocol";
import type { EntityStampCore } from "./modules.core.js";
import { toRegistryCell } from "./registry-mapper.core.js";
import type { CellModuleDescriptor, StagedCellModuleEntry } from "./verify.types.js";

export interface LoadedCellDescriptor extends CellModuleDescriptor {
  readonly file_path: string;
}
const decodeLoadedCellDescriptor = (raw: JcsValue): LoadedCellDescriptor | null => {
  try {
    const decoded = decodeStruct(
      raw,
      {
        file_path: { kind: "string" },
        manifest: { kind: "custom", decode: (value) => decodeCellManifestCore(value) },
        fixtures: { kind: "custom", decode: (value) => decodeCellFixturesCore(value) },
      },
      { label: "staged cell descriptor", code: DiagCode.E_VERIFY_COMPILE, culprit: "cell" },
    );
    return { file_path: decoded.file_path, manifest: decoded.manifest, fixtures: decoded.fixtures };
  } catch {
    return null;
  }
};

type DisplayPath = (filePath: string) => string;

export const parseLoadedCellsCore = (
  rawCells: readonly JcsValue[],
  displayPath: DisplayPath,
): Readonly<Record<string, LoadedCellDescriptor>> => {
  const cells: Record<string, LoadedCellDescriptor> = {};
  for (const raw of rawCells) {
    const descriptor = decodeLoadedCellDescriptor(raw);
    if (descriptor === null)
      throw createCapcliError({ code: DiagCode.E_VERIFY_COMPILE, remedy: "invalid staged cell descriptor", culprit: "cell" });
    const id = descriptor.manifest.id;
    const existing = cells[id];
    if (existing !== undefined) {
      throw createCapcliError({
        code: DiagCode.E_VERIFY_COMPILE,
        remedy: `duplicate cell definition for ${id}: ${displayPath(existing.file_path)} and ${displayPath(descriptor.file_path)}`,
        culprit: "cell",
      });
    }
    cells[id] = descriptor;
  }
  return cells;
};

export type ResourceSpecDecoder = (raw: unknown) => ResourceSpec;

interface LoadedResourceDescriptor {
  readonly spec: ResourceSpec;
  readonly file_path: string;
}

const decodeLoadedResource = (raw: JcsValue, decodeResource: ResourceSpecDecoder): LoadedResourceDescriptor | null => {
  try {
    const decoded = decodeStruct(raw, { file_path: { kind: "string" }, spec: { kind: "jcs" } }, { label: "staged resource descriptor" });
    return { spec: decodeResource(decoded.spec), file_path: decoded.file_path };
  } catch {
    return null;
  }
};

interface LoadedOwnedCore {
  readonly owners: Readonly<Record<string, string | undefined>>;
  readonly paths: Readonly<Record<string, string>>;
}

export interface LoadedResourcesCore extends LoadedOwnedCore {
  readonly resources: Readonly<Record<string, ResourceSpec>>;
}

export interface LoadedExternalViewsCore extends LoadedOwnedCore {
  readonly externalViews: Readonly<Record<string, ExternalViewSpec>>;
}

export const parseLoadedResourcesCore = (
  rawResources: readonly JcsValue[],
  displayPath: DisplayPath,
  decodeResource: ResourceSpecDecoder,
  ownersByPath: ReadonlyMap<string, string | undefined> = new Map(),
): LoadedResourcesCore => {
  const resources: Record<string, ResourceSpec> = {};
  const owners: Record<string, string | undefined> = {};
  const pathById: Record<string, string> = {};
  for (const raw of rawResources) {
    const descriptor = decodeLoadedResource(raw, decodeResource);
    if (descriptor === null)
      throw createCapcliError({
        code: DiagCode.E_VERIFY_COMPILE,
        remedy: `invalid staged resource descriptor: ${isJcsObject(raw) && typeof raw["file_path"] === "string" ? displayPath(raw["file_path"]) : "unknown path"}`,
        culprit: "cell",
      });
    const existingPath = pathById[descriptor.spec.id];
    if (existingPath !== undefined) {
      throw createCapcliError({
        code: DiagCode.E_VERIFY_COMPILE,
        remedy: `duplicate resource definition for ${descriptor.spec.id}: ${displayPath(existingPath)} and ${displayPath(descriptor.file_path)}`,
        culprit: "cell",
      });
    }
    pathById[descriptor.spec.id] = descriptor.file_path;
    resources[descriptor.spec.id] = descriptor.spec;
    owners[descriptor.spec.id] = ownersByPath.get(descriptor.file_path);
  }
  return { resources, owners, paths: pathById };
};
export const entryPathsForCore = (
  loadedCells: Readonly<Record<string, LoadedCellDescriptor>>,
  bundleCellIds: ReadonlySet<string> | undefined,
): Record<string, string> => {
  const entryPaths: Record<string, string> = {};
  for (const [id, descriptor] of objectEntries(loadedCells)) {
    if (bundleCellIds === undefined || bundleCellIds.has(id)) entryPaths[id] = descriptor.file_path;
  }
  return entryPaths;
};
export const buildCellModulesCore = (
  loadedCells: Readonly<Record<string, LoadedCellDescriptor>>,
  bundleCellIds: ReadonlySet<string> | undefined,
  sourceTextByPath: ReadonlyMap<string, string>,
  bundled: Readonly<Record<string, Uint8Array>>,
  stampsByCellId: ReadonlyMap<string, EntityStampCore | undefined> = new Map(),
): { readonly cellModules: Record<string, StagedCellModuleEntry>; readonly registryCells: Record<string, RegistryCellEntry> } => {
  const cellModules: Record<string, StagedCellModuleEntry> = {};
  const registryCells: Record<string, RegistryCellEntry> = {};
  for (const [id, descriptor] of objectEntries(loadedCells)) {
    const module = { manifest: descriptor.manifest, fixtures: descriptor.fixtures };
    registryCells[id] = toRegistryCell(module, stampsByCellId.get(id));
    if (bundleCellIds !== undefined && !bundleCellIds.has(id)) continue;
    cellModules[id] = {
      file_path: descriptor.file_path,
      source_text: sourceTextByPath.get(descriptor.file_path) ?? "",
      workerJsBytes: bundled[id] ?? new Uint8Array(),
      module,
    };
  }
  return { cellModules, registryCells };
};

export const parseLoadedExternalViewsCore = (
  rawExternalViews: readonly JcsValue[],
  displayPath: DisplayPath,
  ownersByPath: ReadonlyMap<string, string | undefined> = new Map(),
): LoadedExternalViewsCore => {
  const externalViews: Record<string, ExternalViewSpec> = {};
  const owners: Record<string, string | undefined> = {};
  const pathByKey: Record<string, string> = {};
  for (const raw of rawExternalViews) {
    let decoded: { readonly file_path: string; readonly spec: JcsValue };
    try {
      decoded = decodeStruct(raw, { file_path: { kind: "string" }, spec: { kind: "jcs" } }, { label: "staged external view descriptor" });
    } catch {
      throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: "invalid staged external view descriptor", culprit: "cell" });
    }
    const filePath = decoded.file_path;
    let spec: ExternalViewSpec;
    try {
      spec = decodeExternalViewSpecCore(decoded.spec);
    } catch (err) {
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `${displayPath(filePath)}: ${errorMessageOfCore(err)}`,
        culprit: "cell",
      });
    }
    const key = registeredViewKeyCore(spec.provider, spec.view);
    const existingPath = pathByKey[key];
    if (existingPath !== undefined)
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `duplicate external view definition for ${key}: ${displayPath(existingPath)} and ${displayPath(filePath)}`,
        culprit: "cell",
      });
    pathByKey[key] = filePath;
    externalViews[key] = spec;
    owners[key] = ownersByPath.get(filePath);
  }
  return { externalViews, owners, paths: pathByKey };
};
