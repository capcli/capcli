import type {
  BuiltCellModule,
  CellManifest,
  RegistryCellEntry,
  RegistryJson,
  StagedBundleArtifact,
  SystemManifest,
} from "@capcli/protocol";

export interface CellModuleDescriptor {
  readonly manifest: BuiltCellModule["manifest"];
  readonly fixtures: BuiltCellModule["fixtures"];
}

export interface StagedSourceRecord {
  readonly file_path: string;
  readonly source_text: string;
  readonly module_id?: string | undefined;
}

export interface StagedCellSupportSource extends StagedSourceRecord {
  readonly cell_id: string;
}

export interface StagedSourceTexts {
  readonly systemManifest: SystemManifest;
  readonly libFileLocs: readonly number[];
  readonly moduleLibFileLocs: Readonly<Record<string, readonly number[]>>;
  readonly libSources: Readonly<Record<string, StagedSourceRecord>>;
  readonly cellSources: Readonly<Record<string, StagedSourceRecord>>;
  readonly cellSupportSources: readonly StagedCellSupportSource[];
  readonly resourceSources: Readonly<Record<string, StagedSourceRecord>>;
  readonly externalViewSources: Readonly<Record<string, StagedSourceRecord>>;
  readonly scenarioSources: Readonly<Record<string, StagedSourceRecord>>;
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
  readonly module_id?: string | undefined;
}

export interface StagedScenarioFile {
  readonly file_path: string;
  readonly module_id?: string | undefined;
}

export interface ExtractedBundleArtifacts extends Pick<RegistryJson, "resources"> {
  readonly systemManifest: SystemManifest;
  readonly libFileLocs: readonly number[];
  readonly cellModules: Readonly<Record<string, StagedCellModuleEntry>>;
  readonly registryCells: Readonly<Record<string, RegistryCellEntry>>;
  readonly views: Readonly<Record<string, StagedExtractedView>>;
  readonly externalViews: NonNullable<RegistryJson["external_views"]>;
  readonly resourceOwners: Readonly<Record<string, string | undefined>>;
  readonly scenarioFiles: readonly StagedScenarioFile[];
}

export type ScenarioHarnessArtifacts = Omit<
  ExtractedBundleArtifacts,
  "libFileLocs" | "cellModules" | "scenarioFiles" | "resourceOwners"
> & {
  readonly cellManifests: Readonly<Record<string, CellManifest>>;
  readonly resourceOwners: Readonly<Record<string, string | null>>;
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

export interface SignedStagedBundle extends StagedBundleArtifact {
  readonly bundle_sig_json?: string | null | undefined;
  readonly bundle_unsigned?: boolean | undefined;
}
