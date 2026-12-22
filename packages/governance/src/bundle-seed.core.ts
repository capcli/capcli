import {
  type JcsValue,
  type RegistryCellEntry,
  type RegistryJson,
  type RegistryViewEntry,
  type ResourceSpec,
  type SourceArchive,
  type SourceArchiveEntry,
  type StagedBundleArtifact,
  type SystemManifest,
  type VaultRef,
  assertSafeRelativePath,
  canonicalizeJcs,
  createCapcliError,
  isPlainObject,
} from "@capcli/protocol";
import { cmpLex } from "@capcli/protocol";
import { jcsStr } from "./contracts-dts.core.js";

const NON_RUNTIME_FILE_RE = /(?:^|\/)SKILL\.md$/;
const NON_RUNTIME_DIR_RE = /(?:^|\/)scenarios\//;

export const isRuntimeArchiveEntry = (entryPath: string): boolean =>
  !NON_RUNTIME_FILE_RE.test(entryPath) && !NON_RUNTIME_DIR_RE.test(entryPath);

export const runtimeArchiveEntries = (archive: SourceArchive): readonly SourceArchiveEntry[] =>
  archive.entries.filter((e) => isRuntimeArchiveEntry(e.path));

export const buildManifestSeedJsonCore = (
  archive: SourceArchive,
  systemManifest: SystemManifest,
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, RegistryViewEntry>>,
  resources: Readonly<Record<string, ResourceSpec>>,
  sha256Bytes: (bytes: Uint8Array) => string,
): string =>
  jcsStr({
    entries: runtimeArchiveEntries(archive)
      .map((e) => ({ path: assertSafeRelativePath(e.path), sha256: sha256Bytes(e.bytes) }))
      .sort((a, b) => cmpLex(a.path, b.path)),
    limits: systemManifest.limits,
    blobs: systemManifest.blobs,
    cells: Object.fromEntries(Object.entries(cells).sort(([a], [b]) => cmpLex(a, b))),
    views: registryViewsCore(views),
    resources: Object.fromEntries(Object.entries(resources).sort(([a], [b]) => cmpLex(a, b))),
  });

const registryViewEntry = (entry: RegistryViewEntry): RegistryViewEntry => {
  const out: RegistryViewEntry = {
    key_col: entry.key_col,
    ...(entry.key_cell !== undefined ? { key_cell: entry.key_cell } : {}),
    ...(entry.priority_col !== undefined ? { priority_col: entry.priority_col } : {}),
    optional_params: entry.optional_params,
    ...(entry.params !== undefined ? { params: entry.params } : {}),
    fence_cols: entry.fence_cols,
    columns: entry.columns,
  };
  const rootOnly = Object.getOwnPropertyDescriptor(entry, "root_only")?.value;
  if (typeof rootOnly === "boolean") Object.assign(out, { root_only: rootOnly });
  return out;
};

export const registryViewsCore = (views: Readonly<Record<string, RegistryViewEntry>>): Readonly<Record<string, RegistryViewEntry>> =>
  Object.fromEntries(
    Object.entries(views)
      .sort(([a], [b]) => cmpLex(a, b))
      .map(([id, entry]) => [id, registryViewEntry(entry)]),
  );

export const collectVaultRefsCore = (resources: Readonly<Record<string, ResourceSpec>>): readonly VaultRef[] =>
  [...new Set(Object.values(resources).flatMap((r) => r.vault_refs))].sort(cmpLex);

export const emitRegistryJsonCore = (
  bundleSha: string,
  systemManifest: SystemManifest,
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, RegistryViewEntry>>,
  resources: Readonly<Record<string, ResourceSpec>>,
): RegistryJson => ({
  bundle_sha256: bundleSha,
  limits: systemManifest.limits,
  blobs: systemManifest.blobs,
  cells: Object.fromEntries(Object.entries(cells).sort(([a], [b]) => cmpLex(a, b))),
  views: registryViewsCore(views),
  resources: Object.fromEntries(Object.entries(resources).sort(([a], [b]) => cmpLex(a, b))),
});

import { toRegistryCell } from "./registry-mapper.core.js";
import { parseAndProveViewSqlDetailedCore } from "./sql-proof.core.js";
import type { CellModuleDescriptor, StagedCellModuleEntry } from "./verify.types.js";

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

export const parseLoadedCellsCore = (rawCells: readonly JcsValue[], stagingDir: string): Readonly<Record<string, LoadedCellDescriptor>> => {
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

export const parseLoadedResourcesCore = (rawResources: readonly JcsValue[], stagingDir: string): Readonly<Record<string, ResourceSpec>> => {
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

export const entryPathsForCore = (
  loadedCells: Readonly<Record<string, LoadedCellDescriptor>>,
  slice: string | undefined,
): Record<string, string> => {
  const entryPaths: Record<string, string> = {};
  for (const [id, descriptor] of Object.entries(loadedCells)) {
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

const comparableViewEntry = (entry: RegistryViewEntry): string =>
  canonicalizeJcs({
    key_col: entry.key_col,
    key_cell: entry.key_cell ?? null,
    priority_col: entry.priority_col ?? null,
    optional_params: entry.optional_params,
    params: entry.params ?? [],
    fence_cols: entry.fence_cols,
    columns: entry.columns.map((c) => ({ name: c.name, type: c.type, field_class: c.field_class })),
  });

export function reproveBundleViewsCore(bundle: StagedBundleArtifact): boolean {
  const stateSchemas = Object.fromEntries(
    Object.entries(bundle.registry.cells).flatMap(([id, e]) => (e.state_schema !== null ? ([[id, e.state_schema]] as const) : [])),
  );
  const files: Record<string, Uint8Array> = { ...bundle.cell_js_files };
  let changed = false;
  for (const [viewId, entry] of Object.entries(bundle.registry.views)) {
    const sqlBytes = files[`views/${viewId}.sql`];
    if (sqlBytes === undefined) throw createCapcliError("E_VERIFY_VIEW", `view ${viewId} sql missing from bundle`, "cell");
    const sqlText = new TextDecoder("utf-8", { fatal: true }).decode(sqlBytes);
    const proven = parseAndProveViewSqlDetailedCore(viewId, sqlText, stateSchemas);
    if (comparableViewEntry(proven.entry) !== comparableViewEntry(entry)) {
      throw createCapcliError("E_SCHEMA_DRIFT", `registry view ${viewId} does not match re-proven view SQL`, "engine");
    }
    const registryRootOnly = Object.getOwnPropertyDescriptor(entry, "root_only")?.value;
    if (typeof registryRootOnly === "boolean" && registryRootOnly !== proven.rootOnly) {
      throw createCapcliError("E_SCHEMA_DRIFT", `registry view ${viewId} root_only does not match re-proven view SQL`, "engine");
    }
    const canonicalBytes = new TextEncoder().encode(proven.canonicalSql);
    if (canonicalBytes.byteLength !== sqlBytes.byteLength || canonicalBytes.some((b, i) => b !== sqlBytes[i])) changed = true;
    files[`views/${viewId}.sql`] = canonicalBytes;
  }
  for (const path of Object.keys(files)) {
    if (path.startsWith("views/") && path.endsWith(".sql") && !Object.hasOwn(bundle.registry.views, path.slice(6, -4))) {
      throw createCapcliError("E_VERIFY_VIEW", `unregistered view sql in bundle: ${path}`, "cell");
    }
  }
  Object.assign(bundle, { cell_js_files: files });
  return changed;
}
