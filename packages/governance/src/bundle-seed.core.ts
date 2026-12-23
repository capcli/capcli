import {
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
  ownPropValue,
} from "@capcli/protocol";
import { sortRecord } from "./contracts-dts.core.js";

const NON_RUNTIME_FILE_RE = /(?:^|\/)SKILL\.md$/;
const NON_RUNTIME_DIR_RE = /(?:^|\/)scenarios\//;
const INSTANCE_CONFIG_RE = /(?:^|\/)(?:\.capcli-root|instance\.json)$/;
export const isRuntimeArchiveEntry = (entryPath: string): boolean =>
  !NON_RUNTIME_FILE_RE.test(entryPath) && !NON_RUNTIME_DIR_RE.test(entryPath) && !INSTANCE_CONFIG_RE.test(entryPath);
export const runtimeArchiveEntries = (archive: SourceArchive): readonly SourceArchiveEntry[] =>
  archive.entries.filter((e) => isRuntimeArchiveEntry(e.path));
export const buildManifestSeedJsonCore = (input: {
  readonly archive: SourceArchive;
  readonly systemManifest: SystemManifest;
  readonly cells: Readonly<Record<string, RegistryCellEntry>>;
  readonly views: Readonly<Record<string, RegistryViewEntry>>;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly sha256Bytes: (bytes: Uint8Array) => string;
}): string => {
  const { archive, systemManifest, cells, views, resources, sha256Bytes } = input;
  return canonicalizeJcs({
    entries: runtimeArchiveEntries(archive)
      .map((e) => ({ path: assertSafeRelativePath(e.path), sha256: sha256Bytes(e.bytes) }))
      .sort((a, b) => cmpLex(a.path, b.path)),
    limits: systemManifest.limits,
    blobs: systemManifest.blobs,
    cells: sortRecord(cells),
    views: registryViewsCore(views),
    resources: sortRecord(resources),
  });
};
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
  const rootOnly = ownPropValue(entry, "root_only");
  if (typeof rootOnly === "boolean") Object.assign(out, { root_only: rootOnly });
  return out;
};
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
): RegistryJson => ({
  bundle_sha256: bundleSha,
  limits: systemManifest.limits,
  blobs: systemManifest.blobs,
  cells: sortRecord(cells),
  views: registryViewsCore(views),
  resources: sortRecord(resources),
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
