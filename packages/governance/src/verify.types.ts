import type {
  BuiltCellModule,
  Diagnostic,
  RegistryCellEntry,
  RegistryViewEntry,
  ResourceSpec,
  ScenarioSpec,
  SystemManifest,
  VaultRef,
} from "@capcli/contracts";

export interface CellAstCheckResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly inferredRights: readonly string[];
}

export interface StagedCellModuleEntry {
  readonly filePath: string;
  readonly sourceText: string;
  readonly workerBundleBytes: number;
  readonly module: BuiltCellModule;
}

export interface StagedExtractedView {
  readonly id: string;
  readonly sql: string;
  readonly entry: RegistryViewEntry;
}

export interface ExtractedBundleArtifacts {
  readonly systemManifest: SystemManifest;
  readonly libFileLocs: readonly number[];
  readonly cellModules: Readonly<Record<string, StagedCellModuleEntry>>;
  readonly registryCells: Readonly<Record<string, RegistryCellEntry>>;
  readonly views: Readonly<Record<string, StagedExtractedView>>;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly scenarios: readonly ScenarioSpec[];
  readonly cellJsFiles: Readonly<Record<string, Uint8Array>>;
  readonly vaultRefs: readonly VaultRef[];
}

export interface ThrashCheckResult {
  readonly blocked: boolean;
  readonly denial_count: number;
  readonly paused_until: number | null;
}
