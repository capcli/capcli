import type { RegistryCellEntry, RegistryJson, RegistryViewEntry, VaultRef } from "@capcli/protocol";
import { sha256Hex } from "@capcli/sdk";
import {
  assembleStagedBundleCore,
  buildManifestSeedJsonCore,
  computeBundleShaCore,
  emitContractsDtsCore,
  emitRegistryJsonCore,
  normalizeArchivePathsCore,
  parseRegistryJsonCore,
} from "./contracts.core";
import { stageSourceArchiveAdapter } from "./verify.adapter";
import type { SourceArchive, StagedBundleArtifact } from "./verify.types";

export function stageArchiveToDir(archive: SourceArchive): string {
  return stageSourceArchiveAdapter(normalizeArchivePathsCore(archive));
}

export function parseRegistryJson(rawJson: string): RegistryJson {
  return parseRegistryJsonCore(rawJson);
}

export function buildBundleMetadata(
  archive: SourceArchive,
  stagingDir: string,
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, RegistryViewEntry>>,
  resources: readonly string[],
  cellJsFiles: Readonly<Record<string, Uint8Array>>,
  vaultRefs: readonly VaultRef[],
): StagedBundleArtifact {
  const manifestKey = sha256Hex(buildManifestSeedJsonCore(archive, cells, views, resources));
  const bundleSha = computeBundleShaCore(manifestKey);
  const registry = emitRegistryJsonCore(bundleSha, cells, views, resources);
  return assembleStagedBundleCore(bundleSha, stagingDir, registry, emitContractsDtsCore(registry), cellJsFiles, vaultRefs);
}
