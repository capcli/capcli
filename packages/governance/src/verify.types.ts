import type {
  BuiltCellModule,
  CellManifest,
  Diagnostic,
  ExternalViewSpec,
  RegistryCellEntry,
  ResourceSpec,
  StagedBundleArtifact,
  SystemManifest,
} from "@capcli/protocol";

export interface CellModuleDescriptor {
  readonly manifest: BuiltCellModule["manifest"];
  readonly fixtures: BuiltCellModule["fixtures"];
}

export interface CellAstCheckResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly inferredRights: readonly string[];
}

export interface StagedSourceTexts {
  readonly systemManifest: SystemManifest;
  readonly libFileLocs: readonly number[];
  readonly libSources: Readonly<Record<string, { readonly file_path: string; readonly source_text: string }>>;
  readonly cellSources: Readonly<Record<string, { readonly file_path: string; readonly source_text: string }>>;
  readonly cellSupportSources: readonly { readonly cell_id: string; readonly file_path: string; readonly source_text: string }[];
  readonly resourceSources: Readonly<Record<string, { readonly file_path: string; readonly source_text: string }>>;
  readonly externalViewSources: Readonly<Record<string, { readonly file_path: string; readonly source_text: string }>>;
  readonly scenarioSources: Readonly<Record<string, { readonly file_path: string; readonly source_text: string }>>;
  readonly views: readonly StagedExtractedView[];
}

export interface StagedCellModuleEntry {
  readonly file_path: string;
  readonly source_text: string;
  readonly workerJsBytes: Uint8Array;
  readonly module: CellModuleDescriptor;
}

export interface StagedExtractedView {
  readonly id: string;
  readonly sql: string;
}

export interface ExtractedBundleArtifacts {
  readonly systemManifest: SystemManifest;
  readonly libFileLocs: readonly number[];
  readonly cellModules: Readonly<Record<string, StagedCellModuleEntry>>;
  readonly registryCells: Readonly<Record<string, RegistryCellEntry>>;
  readonly views: Readonly<Record<string, StagedExtractedView>>;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly externalViews: Readonly<Record<string, ExternalViewSpec>>;
  readonly scenarioFiles: readonly string[];
}

export type ScenarioHarnessArtifacts = Omit<ExtractedBundleArtifacts, "libFileLocs" | "cellModules" | "scenarioFiles"> & {
  readonly cellManifests: Readonly<Record<string, CellManifest>>;
};

export interface ScenarioRunOutcome {
  readonly id: string;
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
}

export interface ThrashCheckResult {
  readonly blocked: boolean;
  readonly denial_count: number;
  readonly paused_until: number | null;
}

/**
 * Staged bundle plus its signature material, when known. Fields stay
 * snake_case: they mirror the on-disk bundle directory entries.
 */
export interface SignedStagedBundle extends StagedBundleArtifact {
  readonly bundle_sig_json?: string | null | undefined;
  readonly bundle_registry_text?: string | undefined;
  readonly bundle_dir_files?: Readonly<Record<string, Uint8Array>> | undefined;
  readonly bundle_unsigned?: boolean | undefined;
}
