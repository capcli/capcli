import {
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
  assertSafeRelativePath,
  canonicalizeJcs,
  cmpLex,
  fromEntries,
  objectValues,
  sortRecord,
  sortRecordEntries,
} from "@capcli/protocol";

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
  readonly systemManifest: SystemManifest;
  readonly externalViews: NonNullable<RegistryJson["external_views"]>;
  readonly sha256Bytes: (bytes: Uint8Array) => string;
}

type RegistrySeedFields = Pick<BundleSeedInput, "cells" | "views" | "resources" | "externalViews"> & {
  readonly systemManifest: SystemManifest;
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
  limits: input.systemManifest.limits,
  blobs: input.systemManifest.blobs,
  cells: sortRecord(input.cells),
  views: registryViewsCore(input.views),
  resources: sortRecord(input.resources),
  ...(Object.keys(input.externalViews).length > 0 ? { external_views: sortRecord(input.externalViews) } : {}),
  ...(input.systemManifest.modules !== undefined && input.systemManifest.modules.length > 0
    ? { modules: sortedModuleEntriesCore(input.systemManifest.modules) }
    : {}),
});

export const buildManifestSeedJsonCore = (input: BundleSeedInput): string => {
  const { archive, systemManifest, cells, views, resources, externalViews, sha256Bytes } = input;
  return canonicalizeJcs({
    entries: runtimeArchiveEntries(archive)
      .map((e) => ({ path: assertSafeRelativePath(e.path), sha256: sha256Bytes(e.bytes) }))
      .sort((a, b) => cmpLex(a.path, b.path)),
    ...registrySeedFields({ systemManifest, cells, views, resources, externalViews }),
    ...(systemManifest.view_providers !== undefined && systemManifest.view_providers.length > 0
      ? { view_providers: [...systemManifest.view_providers].sort(cmpLex) }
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
  systemManifest: SystemManifest,
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, ViewSpec>>,
  resources: Readonly<Record<string, ResourceSpec>>,
  externalViews: Readonly<Record<string, ExternalViewSpec>>,
): RegistryJson => ({
  bundle_sha256: bundleSha,
  ...registrySeedFields({ systemManifest, cells, views, resources, externalViews }),
});

export const assembleStagedBundleCore = (input: {
  readonly bundleSha: string;
  readonly bundleDir: string;
  readonly registry: RegistryJson;
  readonly contractsDts: string;
  readonly cellJsFiles: Readonly<Record<string, Uint8Array>>;
  readonly vaultRefs: readonly VaultRef[];
}): StagedBundleArtifact => {
  const { bundleSha, bundleDir, registry, contractsDts, cellJsFiles, vaultRefs } = input;
  return {
    bundle_sha256: bundleSha,
    bundle_dir: bundleDir,
    registry,
    contracts_dts: contractsDts,
    cell_js_files: sortRecord(cellJsFiles),
    vault_refs: [...new Set(vaultRefs)].sort(cmpLex),
  };
};
