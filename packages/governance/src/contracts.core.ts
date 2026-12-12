import {
  type Diagnostic,
  type RegistryCellEntry,
  type RegistryJson,
  type RegistryViewEntry,
  UnimplementedError,
  type VaultRef,
} from "@capcli/protocol";
import type { SourceArchive, StagedBundleArtifact } from "./verify.types";

export function normalizeArchivePathsCore(_archive: SourceArchive): SourceArchive {
  throw new UnimplementedError("governance.normalizeArchivePaths");
}

export function buildManifestSeedJsonCore(
  _archive: SourceArchive,
  _cells: Readonly<Record<string, RegistryCellEntry>>,
  _views: Readonly<Record<string, RegistryViewEntry>>,
  _resources: readonly string[],
): string {
  throw new UnimplementedError("governance.buildManifestSeed");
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

export function assembleStagedBundleCore(
  _bundleSha: string,
  _stagingDir: string,
  _registry: RegistryJson,
  _contractsDts: string,
  _cellJsFiles: Readonly<Record<string, Uint8Array>>,
  _vaultRefs: readonly VaultRef[],
): StagedBundleArtifact {
  throw new UnimplementedError("governance.assembleBundle");
}

export function checkRefReachabilityCore(_registry: RegistryJson): readonly Diagnostic[] {
  throw new UnimplementedError("governance.checkReachability");
}

export function detectNearDuplicateCellsCore(_registry: RegistryJson): readonly Diagnostic[] {
  throw new UnimplementedError("governance.detectDuplicates");
}

export function parseRegistryJsonCore(_rawJson: string): RegistryJson {
  throw new UnimplementedError("governance.parseRegistryJson");
}
