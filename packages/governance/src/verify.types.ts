import type {
  BuiltCellModule,
  Diagnostic,
  RegistryCellEntry,
  RegistryJson,
  RegistryViewEntry,
  ResourceSpec,
  ScenarioSpec,
  SystemManifest,
  VaultRef,
} from "@capcli/protocol";

export interface SourceArchiveEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface SourceArchive {
  readonly entries: readonly SourceArchiveEntry[];
  readonly sliceCell?: string | undefined;
}

export interface VerifyOptions {
  readonly fast?: boolean | undefined;
  readonly contractsOnly?: boolean | undefined;
  readonly inferRights?: boolean | undefined;
  readonly sliceCell?: string | undefined;
  readonly noSurface?: boolean | undefined;
  readonly tsLibDir?: string | undefined;
  readonly worktreeDir?: string | undefined;
  readonly bundlesDir?: string | undefined;
}

export type VerifyStageName = "compile_ast" | "determinism" | "resources" | "views" | "snapshot" | "scenarios" | "surface_golden";

export interface VerifyStageResult {
  readonly stage: VerifyStageName;
  readonly ok: boolean;
  readonly duration_ms: number;
  readonly diagnostics: readonly Diagnostic[];
}

export interface VerifyReport {
  readonly ok: boolean;
  readonly bundle_sha256: string;
  readonly registry: RegistryJson;
  readonly contracts_dts: string;
  readonly stages: readonly VerifyStageResult[];
  readonly staged_bundle?: StagedBundleArtifact | undefined;
  readonly inferred_rights?: Readonly<Record<string, readonly string[]>> | undefined;
}

export interface StagedBundleArtifact {
  readonly bundle_sha256: string;
  readonly staging_dir: string;
  readonly registry: RegistryJson;
  readonly contracts_dts: string;
  readonly cell_js_files: Readonly<Record<string, Uint8Array>>;
  readonly vault_refs: readonly VaultRef[];
}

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
