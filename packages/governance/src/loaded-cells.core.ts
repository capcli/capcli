import {
  DiagCode,
  type ExternalViewSpec,
  type JcsValue,
  type RegistryCellEntry,
  type ResourceSpec,
  createCapcliError,
  isArrayOf,
  isJcsObject,
  objectEntries,
} from "@capcli/protocol";
import { decodeExternalViewSpecCore, externalViewKeyCore } from "./external-view.core.js";
import { toRegistryCell } from "./registry-mapper.core.js";
import type { CellModuleDescriptor, StagedCellModuleEntry } from "./verify.types.js";

interface LoadedCellDescriptor extends CellModuleDescriptor {
  readonly file_path: string;
}
const isLoadedCellDescriptor = (v: JcsValue): v is Readonly<Record<string, JcsValue>> & LoadedCellDescriptor => {
  if (!isJcsObject(v) || typeof v["file_path"] !== "string" || !isArrayOf(v["fixtures"])) return false;
  const manifest = v["manifest"];
  return isJcsObject(manifest) && typeof manifest["id"] === "string" && manifest["id"].length > 0;
};

/** Display-path relativizer injected by the wire layer (runtime path adapter). */
type DisplayPath = (filePath: string) => string;

export const parseLoadedCellsCore = (
  rawCells: readonly JcsValue[],
  displayPath: DisplayPath,
): Readonly<Record<string, LoadedCellDescriptor>> => {
  const cells: Record<string, LoadedCellDescriptor> = {};
  for (const raw of rawCells) {
    if (!isLoadedCellDescriptor(raw))
      throw createCapcliError({ code: DiagCode.E_VERIFY_COMPILE, remedy: "invalid staged cell descriptor", culprit: "cell" });
    const id = raw.manifest.id;
    const existing = cells[id];
    if (existing !== undefined) {
      throw createCapcliError({
        code: DiagCode.E_VERIFY_COMPILE,
        remedy: `duplicate cell definition for ${id}: ${displayPath(existing.file_path)} and ${displayPath(raw.file_path)}`,
        culprit: "cell",
      });
    }
    cells[id] = raw;
  }
  return cells;
};

/**
 * Resource-spec decoder injected by the wire layer (engine
 * decodeResourceSpecCore): structural + semantic validation of an unknown
 * staged descriptor, throwing on any malformed field. Core stays pure and
 * never imports the engine parser itself.
 */
export type ResourceSpecDecoder = (raw: unknown) => ResourceSpec;

interface LoadedResourceDescriptor {
  readonly spec: ResourceSpec;
  readonly file_path: string;
}

const decodeLoadedResource = (raw: JcsValue, decodeResource: ResourceSpecDecoder): LoadedResourceDescriptor | null => {
  if (!isJcsObject(raw) || typeof raw["file_path"] !== "string") return null;
  try {
    return { spec: decodeResource(raw["spec"]), file_path: raw["file_path"] };
  } catch {
    return null;
  }
};

export const parseLoadedResourcesCore = (
  rawResources: readonly JcsValue[],
  displayPath: DisplayPath,
  decodeResource: ResourceSpecDecoder,
): Readonly<Record<string, ResourceSpec>> => {
  const resources: Record<string, ResourceSpec> = {};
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
  }
  return resources;
};
export const entryPathsForCore = (
  loadedCells: Readonly<Record<string, LoadedCellDescriptor>>,
  slice: string | undefined,
): Record<string, string> => {
  const entryPaths: Record<string, string> = {};
  for (const [id, descriptor] of objectEntries(loadedCells)) {
    if (slice === undefined || id === slice) entryPaths[id] = descriptor.file_path;
  }
  return entryPaths;
};
export const buildCellModulesCore = (
  loadedCells: Readonly<Record<string, LoadedCellDescriptor>>,
  slice: string | undefined,
  sourceTextByPath: ReadonlyMap<string, string>,
  bundled: Readonly<Record<string, Uint8Array>>,
): { readonly cellModules: Record<string, StagedCellModuleEntry>; readonly registryCells: Record<string, RegistryCellEntry> } => {
  const cellModules: Record<string, StagedCellModuleEntry> = {};
  const registryCells: Record<string, RegistryCellEntry> = {};
  for (const [id, descriptor] of objectEntries(loadedCells)) {
    const module = { manifest: descriptor.manifest, fixtures: descriptor.fixtures };
    registryCells[id] = toRegistryCell(module);
    if (slice !== undefined && id !== slice) continue;
    cellModules[id] = {
      file_path: descriptor.file_path,
      source_text: sourceTextByPath.get(descriptor.file_path) ?? "",
      workerJsBytes: bundled[id] ?? new Uint8Array(),
      module,
    };
  }
  return { cellModules, registryCells };
};

/**
 * Decode staged `contracts/views/*.ts` descriptors into specs keyed
 * `<provider>.<view>`. Offline data validation only; no provider process
 * is ever spawned here or in the descriptor loader.
 */
export const parseLoadedExternalViewsCore = (
  rawExternalViews: readonly JcsValue[],
  displayPath: DisplayPath,
): Readonly<Record<string, ExternalViewSpec>> => {
  const externalViews: Record<string, ExternalViewSpec> = {};
  const pathByKey: Record<string, string> = {};
  for (const raw of rawExternalViews) {
    if (!isJcsObject(raw) || typeof raw["file_path"] !== "string")
      throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: "invalid staged external view descriptor", culprit: "cell" });
    const filePath = raw["file_path"];
    let spec: ExternalViewSpec;
    try {
      spec = decodeExternalViewSpecCore(raw["spec"]);
    } catch (err) {
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `${displayPath(filePath)}: ${err instanceof Error ? err.message : String(err)}`,
        culprit: "cell",
      });
    }
    const key = externalViewKeyCore(spec);
    const existingPath = pathByKey[key];
    if (existingPath !== undefined)
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `duplicate external view definition for ${key}: ${displayPath(existingPath)} and ${displayPath(filePath)}`,
        culprit: "cell",
      });
    pathByKey[key] = filePath;
    externalViews[key] = spec;
  }
  return externalViews;
};
