import type { RegistryCellEntry, RegistryViewEntry } from "@capcli/protocol";
import { canonicalizeJcs, sha256Hex } from "@capcli/sdk";
import {
  assembleStagedBundleCore,
  computeBundleShaCore,
  emitContractsDtsCore,
  emitRegistryJsonCore,
  stageSourceArchiveCore,
} from "./contracts.core";
import type { SourceArchive, StagedBundleArtifact } from "./verify.types";

export function stageArchiveToDir(archive: SourceArchive, stagingDir: string): string {
  return stageSourceArchiveCore(archive, stagingDir);
}

export function buildBundleMetadata(
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, RegistryViewEntry>>,
  resources: readonly string[],
): StagedBundleArtifact {
  const manifestKey = sha256Hex(canonicalizeJcs({ cells: Object.keys(cells), views: Object.keys(views), resources }));
  const bundleSha = computeBundleShaCore(manifestKey);
  const registry = emitRegistryJsonCore(bundleSha, cells, views, resources);
  return assembleStagedBundleCore(bundleSha, registry, emitContractsDtsCore(registry));
}
