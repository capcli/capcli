import {
  DiagCode,
  type JcsValue,
  type RegistryCellEntry,
  type ResourceSpec,
  createCapcliError,
  isArrayOf,
  isPlainObject,
  objectEntries,
} from "@capcli/protocol";
import { toRegistryCell } from "./registry-mapper.core.js";
import type { CellModuleDescriptor, StagedCellModuleEntry } from "./verify.types.js";

interface LoadedCellDescriptor extends CellModuleDescriptor {
  readonly filePath: string;
}
const isLoadedCellDescriptor = (v: JcsValue): v is Readonly<Record<string, JcsValue>> & LoadedCellDescriptor => {
  if (!isPlainObject(v) || typeof v["filePath"] !== "string" || !isArrayOf(v["fixtures"])) return false;
  const manifest = v["manifest"];
  return isPlainObject(manifest) && typeof manifest["id"] === "string" && manifest["id"].length > 0;
};
const relativeToStaging = (stagingDir: string, filePath: string): string =>
  filePath.startsWith(`${stagingDir}/`) ? filePath.slice(stagingDir.length + 1) : filePath;
export const parseLoadedCellsCore = (rawCells: readonly JcsValue[], stagingDir: string): Readonly<Record<string, LoadedCellDescriptor>> => {
  const cells: Record<string, LoadedCellDescriptor> = {};
  for (const raw of rawCells) {
    if (!isLoadedCellDescriptor(raw))
      throw createCapcliError({ code: DiagCode.E_VERIFY_COMPILE, remedy: "invalid staged cell descriptor", culprit: "cell" });
    const id = raw.manifest.id;
    const existing = cells[id];
    if (existing !== undefined) {
      throw createCapcliError({
        code: DiagCode.E_VERIFY_COMPILE,
        remedy: `duplicate cell definition for ${id}: ${relativeToStaging(stagingDir, existing.filePath)} and ${relativeToStaging(stagingDir, raw.filePath)}`,
        culprit: "cell",
      });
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
export const parseLoadedResourcesCore = (rawResources: readonly JcsValue[], stagingDir: string): Readonly<Record<string, ResourceSpec>> => {
  const resources: Record<string, ResourceSpec> = {};
  const pathById: Record<string, string> = {};
  for (const raw of rawResources) {
    if (!isLoadedResourceDescriptor(raw))
      throw createCapcliError({
        code: DiagCode.E_VERIFY_COMPILE,
        remedy: `invalid staged resource descriptor: ${isPlainObject(raw) && typeof raw["filePath"] === "string" ? relativeToStaging(stagingDir, raw["filePath"]) : "unknown path"}`,
        culprit: "cell",
      });
    const existingPath = pathById[raw.spec.id];
    if (existingPath !== undefined) {
      throw createCapcliError({
        code: DiagCode.E_VERIFY_COMPILE,
        remedy: `duplicate resource definition for ${raw.spec.id}: ${relativeToStaging(stagingDir, existingPath)} and ${relativeToStaging(stagingDir, raw.filePath)}`,
        culprit: "cell",
      });
    }
    pathById[raw.spec.id] = raw.filePath;
    resources[raw.spec.id] = raw.spec;
  }
  return resources;
};
export const entryPathsForCore = (
  loadedCells: Readonly<Record<string, LoadedCellDescriptor>>,
  slice: string | undefined,
): Record<string, string> => {
  const entryPaths: Record<string, string> = {};
  for (const [id, descriptor] of objectEntries(loadedCells)) {
    if (slice === undefined || id === slice) entryPaths[id] = descriptor.filePath;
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
      filePath: descriptor.filePath,
      sourceText: sourceTextByPath.get(descriptor.filePath) ?? "",
      workerJsBytes: bundled[id] ?? new Uint8Array(),
      module,
    };
  }
  return { cellModules, registryCells };
};
