import { type Diagnostic, type RegistryCellEntry, type RegistryJson, type RegistryViewEntry, UnimplementedError } from "@capcli/protocol";
import type { SourceArchive, StagedBundleArtifact } from "./verify.types";

export function normalizeArchivePathsCore(_archive: SourceArchive): SourceArchive {
  throw new UnimplementedError("governance.normalizeArchivePaths");
}

export function computeBundleShaCore(_canonicalManifestJson: string): string {
  throw new UnimplementedError("governance.computeBundleSha");
}

export function emitRegistryJsonCore(
  _bundleSha: string,
  _cells: Readonly<Record<string, RegistryCellEntry>>,
  _views: Readonly<Record<string, RegistryViewEntry>>,
  _resources: readonly string[],
): RegistryJson {
  throw new UnimplementedError("governance.emitRegistry");
}

export function emitContractsDtsCore(_registry: RegistryJson): string {
  throw new UnimplementedError("governance.emitContractsDts");
}

export function assembleStagedBundleCore(_bundleSha: string, _registry: RegistryJson, _contractsDts: string): StagedBundleArtifact {
  throw new UnimplementedError("governance.assembleBundle");
}

export function checkRefReachabilityCore(_registry: RegistryJson): readonly Diagnostic[] {
  throw new UnimplementedError("governance.checkReachability");
}

export function detectNearDuplicateCellsCore(_registry: RegistryJson): readonly Diagnostic[] {
  throw new UnimplementedError("governance.detectDuplicates");
}

export function stageSourceArchiveCore(_archive: SourceArchive, _stagingDir: string): string {
  throw new UnimplementedError("governance.stageArchive");
}
