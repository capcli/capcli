import type { RegistryCellEntry, RegistryJson, RegistryViewEntry, ResourceSpec, VaultRef } from "@capcli/protocol";
import { sha256Hex } from "@capcli/sdk";
import {
  assembleStagedBundleCore,
  buildManifestSeedJsonCore,
  emitContractsDtsCore,
  emitRegistryJsonCore,
  normalizeArchivePathsCore,
  parseRegistryJsonCore,
} from "./contracts.core";
import { readStagedBundleDirAdapter, stageSourceArchiveAdapter } from "./verify.adapter";
import type { SourceArchive, StagedBundleArtifact } from "./verify.types";

export function stageArchiveToDir(archive: SourceArchive): string {
  return stageSourceArchiveAdapter(normalizeArchivePathsCore(archive));
}

export function parseRegistryJson(rawJson: string): RegistryJson {
  return parseRegistryJsonCore(rawJson);
}

export function loadStagedBundle(bundlesDir: string, bundleSha: string): StagedBundleArtifact {
  return readStagedBundleDirAdapter(bundlesDir, bundleSha);
}

export function buildBundleMetadata(
  archive: SourceArchive,
  stagingDir: string,
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, RegistryViewEntry>>,
  resources: Readonly<Record<string, ResourceSpec>>,
  cellJsFiles: Readonly<Record<string, Uint8Array>>,
  vaultRefs: readonly VaultRef[],
): StagedBundleArtifact {
  const bundleSha = sha256Hex(buildManifestSeedJsonCore(archive, cells, views, resources));
  const registry = emitRegistryJsonCore(bundleSha, cells, views, resources);
  return assembleStagedBundleCore(bundleSha, stagingDir, registry, emitContractsDtsCore(registry), cellJsFiles, vaultRefs);
}
