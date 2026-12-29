import {
  type ExternalViewSpec,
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
} from "@capcli/protocol";
import { sortRecordCore, sortedEntriesCore } from "./sorted-entries.core.js";

const NON_RUNTIME_FILE_RE = /(?:^|\/)SKILL\.md$/;
const NON_RUNTIME_DIR_RE = /(?:^|\/)scenarios\//;
const INSTANCE_CONFIG_RE = /(?:^|\/)(?:\.capcli-root|instance\.json)$/;
export const isRuntimeArchiveEntry = (entryPath: string): boolean =>
  !NON_RUNTIME_FILE_RE.test(entryPath) && !NON_RUNTIME_DIR_RE.test(entryPath) && !INSTANCE_CONFIG_RE.test(entryPath);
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

const registrySeedFields = (input: RegistrySeedFields) => ({
  limits: input.systemManifest.limits,
  blobs: input.systemManifest.blobs,
  cells: sortRecordCore(input.cells),
  views: registryViewsCore(input.views),
  resources: sortRecordCore(input.resources),
  ...(Object.keys(input.externalViews).length > 0 ? { external_views: sortRecordCore(input.externalViews) } : {}),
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
  fromEntries(sortedEntriesCore(views).map(([id, entry]) => [id, registryViewEntry(entry)]));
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
    cell_js_files: sortRecordCore(cellJsFiles),
    vault_refs: [...new Set(vaultRefs)].sort(cmpLex),
  };
};
