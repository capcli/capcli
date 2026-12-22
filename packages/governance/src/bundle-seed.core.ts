import {
  type RegistryCellEntry,
  type RegistryJson,
  type RegistryViewEntry,
  type ResourceSpec,
  type SourceArchive,
  type SourceArchiveEntry,
  type SystemManifest,
  type VaultRef,
  assertSafeRelativePath,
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
    views: Object.fromEntries(Object.entries(views).sort(([a], [b]) => cmpLex(a, b))),
    resources: Object.fromEntries(Object.entries(resources).sort(([a], [b]) => cmpLex(a, b))),
  });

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
  views: Object.fromEntries(Object.entries(views).sort(([a], [b]) => cmpLex(a, b))),
  resources: Object.fromEntries(Object.entries(resources).sort(([a], [b]) => cmpLex(a, b))),
});
