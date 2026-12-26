import {
  type ExternalViewSpec,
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
  cmpLex,
  fromEntries,
  objectEntries,
  objectValues,
} from "@capcli/protocol";
import { sortRecord } from "./contracts-dts.core.js";

const NON_RUNTIME_FILE_RE = /(?:^|\/)SKILL\.md$/;
const NON_RUNTIME_DIR_RE = /(?:^|\/)scenarios\//;
const INSTANCE_CONFIG_RE = /(?:^|\/)(?:\.capcli-root|instance\.json)$/;
export const isRuntimeArchiveEntry = (entryPath: string): boolean =>
  !NON_RUNTIME_FILE_RE.test(entryPath) && !NON_RUNTIME_DIR_RE.test(entryPath) && !INSTANCE_CONFIG_RE.test(entryPath);
export const runtimeArchiveEntries = (archive: SourceArchive): readonly SourceArchiveEntry[] =>
  archive.entries.filter((e) => isRuntimeArchiveEntry(e.path));
export interface BundleSeedInput {
  readonly archive: SourceArchive;
  readonly systemManifest: SystemManifest;
  readonly cells: Readonly<Record<string, RegistryCellEntry>>;
  readonly views: Readonly<Record<string, RegistryViewEntry>>;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly externalViews: Readonly<Record<string, ExternalViewSpec>>;
  readonly sha256Bytes: (bytes: Uint8Array) => string;
}

type RegistrySeedFields = Pick<BundleSeedInput, "cells" | "views" | "resources" | "externalViews"> & {
  readonly systemManifest: SystemManifest;
};

const registrySeedFields = (input: RegistrySeedFields) => ({
  limits: input.systemManifest.limits,
  blobs: input.systemManifest.blobs,
  cells: sortRecord(input.cells),
  views: registryViewsCore(input.views),
  resources: sortRecord(input.resources),
  ...(Object.keys(input.externalViews).length > 0 ? { external_views: sortRecord(input.externalViews) } : {}),
});

export const buildManifestSeedJsonCore = (input: BundleSeedInput): string => {
  const { archive, systemManifest, cells, views, resources, externalViews, sha256Bytes } = input;
  // `contracts/views/*.ts` are runtime archive entries, so their bytes are
  // hashed into bundle_sha256 via `entries`; the decoded specs and the
  // declared providers are seeded explicitly as well. Both are omitted
  // when empty so bundles without external views keep their seed shape.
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
const registryViewEntry = (entry: RegistryViewEntry): RegistryViewEntry => ({
  key_col: entry.key_col,
  ...(entry.key_cell !== undefined ? { key_cell: entry.key_cell } : {}),
  ...(entry.priority_col !== undefined ? { priority_col: entry.priority_col } : {}),
  optional_params: entry.optional_params,
  ...(entry.params !== undefined ? { params: entry.params } : {}),
  fence_cols: entry.fence_cols,
  ...(entry.root_only !== undefined ? { root_only: entry.root_only } : {}),
  columns: entry.columns,
});
const registryViewsCore = (views: Readonly<Record<string, RegistryViewEntry>>): Readonly<Record<string, RegistryViewEntry>> =>
  fromEntries(
    objectEntries(views)
      .sort(([a], [b]) => cmpLex(a, b))
      .map(([id, entry]) => [id, registryViewEntry(entry)]),
  );
export const collectVaultRefsCore = (resources: Readonly<Record<string, ResourceSpec>>): readonly VaultRef[] =>
  [...new Set(objectValues(resources).flatMap((r) => r.vault_refs))].sort(cmpLex);
export const emitRegistryJsonCore = (
  bundleSha: string,
  systemManifest: SystemManifest,
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, RegistryViewEntry>>,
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
