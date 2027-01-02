import {
  DiagCode,
  type ExternalViewSpec,
  type ModuleManifestEntry,
  type RegistryCellEntry,
  type RegistryJson,
  type ResourceSpec,
  type SourceArchive,
  type SourceArchiveEntry,
  type StagedBundleArtifact,
  type SystemManifest,
  type VaultRef,
  type ViewSpec,
  assertEntityId,
  assertSafeRelativePath,
  canonicalizeJcs,
  cmpLex,
  decodeUtf8,
  failCore,
  fromEntries,
  objectEntries,
  objectValues,
  resolveModuleFieldsCore,
  sortRecord,
  sortRecordEntries,
  utf8Bytes,
} from "@capcli/protocol";
import { buildModuleIndexCore, isPrivateModuleEntityCore } from "./modules.core.js";
import { proveViewEntryWithRefsCore } from "./sql-proof.core.js";

const NON_RUNTIME_FILE_RE = /(?:^|\/)SKILL\.md$/;
const NON_RUNTIME_DIR_RE = /(?:^|\/)scenarios\//;
const INSTANCE_CONFIG_RE = /(?:^|\/)(?:\.capcli-root|instance\.json)$/;
const MODULE_SOURCE_ENTRY_RE = /^modules\/[a-z][a-z0-9_]*\/(?:(?:cells|views|resources|lib|scenarios)\/.+|contracts\/views\/.+)$/;
export const isRuntimeArchiveEntry = (entryPath: string): boolean => {
  if (NON_RUNTIME_FILE_RE.test(entryPath) || NON_RUNTIME_DIR_RE.test(entryPath) || INSTANCE_CONFIG_RE.test(entryPath)) return false;
  if (entryPath.startsWith("modules/")) return MODULE_SOURCE_ENTRY_RE.test(entryPath);
  return true;
};
export const runtimeArchiveEntries = (archive: SourceArchive): readonly SourceArchiveEntry[] =>
  archive.entries.filter((e) => isRuntimeArchiveEntry(e.path));
export interface BundleSeedInput extends Pick<RegistryJson, "cells" | "views" | "resources"> {
  readonly archive: SourceArchive;
  readonly system_manifest: SystemManifest;
  readonly external_views: NonNullable<RegistryJson["external_views"]>;
  readonly sha256_bytes: (bytes: Uint8Array) => string;
}

type RegistrySeedFields = Pick<BundleSeedInput, "cells" | "views" | "resources" | "external_views"> & {
  readonly system_manifest: SystemManifest;
};

const sortedModuleEntriesCore = (modules: readonly ModuleManifestEntry[]): readonly ModuleManifestEntry[] =>
  [...modules]
    .sort((a, b) => cmpLex(a.id, b.id))
    .map((entry) => ({
      id: entry.id,
      source: entry.source,
      sha256: entry.sha256,
      exports: {
        cells: [...entry.exports.cells].sort(cmpLex),
        views: [...entry.exports.views].sort(cmpLex),
        external_views: [...entry.exports.external_views].sort(cmpLex),
        resources: [...entry.exports.resources].sort(cmpLex),
      },
    }));

const registrySeedFields = (input: RegistrySeedFields) => ({
  limits: input.system_manifest.limits,
  blobs: input.system_manifest.blobs,
  cells: sortRecord(input.cells),
  views: registryViewsCore(input.views),
  resources: sortRecord(input.resources),
  ...(Object.keys(input.external_views).length > 0 ? { external_views: sortRecord(input.external_views) } : {}),
  ...(input.system_manifest.modules !== undefined && input.system_manifest.modules.length > 0
    ? { modules: sortedModuleEntriesCore(input.system_manifest.modules) }
    : {}),
});

export const buildManifestSeedJsonCore = (input: BundleSeedInput): string => {
  const { archive, system_manifest, cells, views, resources, external_views, sha256_bytes } = input;
  return canonicalizeJcs({
    entries: runtimeArchiveEntries(archive)
      .map((e) => ({ path: assertSafeRelativePath(e.path), sha256: sha256_bytes(e.bytes) }))
      .sort((a, b) => cmpLex(a.path, b.path)),
    ...registrySeedFields({ system_manifest, cells, views, resources, external_views }),
    ...(system_manifest.view_providers !== undefined && system_manifest.view_providers.length > 0
      ? { view_providers: [...system_manifest.view_providers].sort(cmpLex) }
      : {}),
  });
};
const registryViewEntry = (
  entry: ViewSpec & { readonly canonical_sql?: string | undefined; readonly distinct?: boolean | undefined },
): ViewSpec => {
  const { key_cell, priority_col, params, canonical_sql: _canonical_sql, distinct: _distinct, ...rest } = entry;
  return Object.assign(
    { ...rest },
    key_cell !== undefined ? { key_cell } : {},
    priority_col !== undefined ? { priority_col } : {},
    params !== undefined ? { params } : {},
  );
};
const registryViewsCore = (views: Readonly<Record<string, ViewSpec>>): Readonly<Record<string, ViewSpec>> =>
  fromEntries(sortRecordEntries(views).map(([id, entry]) => [id, registryViewEntry(entry)]));
export const collectVaultRefsCore = (resources: Readonly<Record<string, ResourceSpec>>): readonly VaultRef[] =>
  [...new Set(objectValues(resources).flatMap((r) => r.vault_refs))].sort(cmpLex);
export const emitRegistryJsonCore = (
  bundleSha: string,
  system_manifest: SystemManifest,
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, ViewSpec>>,
  resources: Readonly<Record<string, ResourceSpec>>,
  external_views: Readonly<Record<string, ExternalViewSpec>>,
): RegistryJson => ({
  bundle_sha256: bundleSha,
  ...registrySeedFields({ system_manifest, cells, views, resources, external_views }),
});

export const assembleStagedBundleCore = (input: StagedBundleArtifact): StagedBundleArtifact => ({
  ...input,
  cell_js_files: sortRecord(input.cell_js_files),
  vault_refs: [...new Set(input.vault_refs)].sort(cmpLex),
});

export function assertBundleViewsCanonicalCore(bundle: StagedBundleArtifact): void {
  const stateSchemas = fromEntries(
    objectEntries(bundle.registry.cells).flatMap(([id, e]) => (e.state_schema !== null ? ([[id, e.state_schema]] as const) : [])),
  );
  const index = buildModuleIndexCore(bundle.registry.modules);
  for (const [viewId, entry] of objectEntries(bundle.registry.views)) {
    const sqlBytes = bundle.cell_js_files[`views/${viewId}.sql`];
    if (sqlBytes === undefined) failCore(DiagCode.E_VERIFY_VIEW, `view ${viewId} sql missing from bundle`, "cell");
    const { entry: proven, cell_type_refs } = proveViewEntryWithRefsCore(viewId, decodeUtf8(sqlBytes), stateSchemas, entry);
    const owner = resolveModuleFieldsCore(bundle.registry, "views", viewId).module;
    for (const ref of cell_type_refs) {
      if (bundle.registry.cells[ref] !== undefined && isPrivateModuleEntityCore(index, "cells", ref, owner))
        failCore(DiagCode.E_VERIFY_SCOPE, `view ${viewId} references private module cell_type ${ref}`, "cell");
    }
    if (owner !== undefined && !proven.canonical_sql.includes(":scope_key"))
      failCore(DiagCode.E_VERIFY_SCOPE, `module view ${viewId} must bind :scope_key`, "cell");
    const canonicalBytes = utf8Bytes(proven.canonical_sql);
    if (canonicalBytes.byteLength !== sqlBytes.byteLength || canonicalBytes.some((b, i) => b !== sqlBytes[i]))
      failCore(DiagCode.E_SCHEMA_DRIFT, "bundle view SQL is not in canonical proven form; re-run verify", "engine");
  }
  for (const path of Object.keys(bundle.cell_js_files)) {
    if (path.startsWith("views/") && path.endsWith(".sql") && !Object.hasOwn(bundle.registry.views, path.slice(6, -4)))
      failCore(DiagCode.E_VERIFY_VIEW, `unregistered view sql in bundle: ${path}`, "cell");
  }
}

export function countCodeLoc(text: string): number {
  return text.split("\n").reduce(
    (acc: { readonly count: number; readonly inBlock: boolean }, line) => {
      const t = line.trim();
      if (acc.inBlock) return { count: acc.count, inBlock: !t.includes("*/") };
      if (t.length === 0 || t.startsWith("//")) return acc;
      if (t.startsWith("/*")) return { count: acc.count, inBlock: !t.includes("*/") };
      return { count: acc.count + 1, inBlock: false };
    },
    { count: 0, inBlock: false },
  ).count;
}

export const parseCellPath = (rel: string): { readonly cellId: string; readonly isEntry: boolean } => {
  const sub = rel.slice(6);
  const slash = sub.indexOf("/");
  if (slash === -1) return { cellId: assertEntityId(sub.slice(0, -3), "cell id"), isEntry: true };
  const cellId = assertEntityId(sub.slice(0, slash), "cell id");
  return { cellId, isEntry: sub.slice(slash + 1) === "index.ts" };
};

export const externalViewSourceId = (rel: string): string => assertEntityId(rel.slice("contracts/views/".length, -3), "external view id");

export const isExternalViewSourcePath = (rel: string): boolean =>
  rel.startsWith("contracts/views/") && rel.endsWith(".ts") && !rel.slice("contracts/views/".length).includes("/");
