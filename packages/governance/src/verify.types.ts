import type { BuiltCellModule, Diagnostic, RegistryCellEntry, ResourceSpec, ScenarioSpec, SystemManifest } from "@capcli/protocol";

export interface CellAstCheckResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly inferredRights: readonly string[];
}

export interface StagedSourceTexts {
  readonly systemManifest: SystemManifest;
  readonly libFileLocs: readonly number[];
  readonly cellSources: Readonly<Record<string, { readonly filePath: string; readonly sourceText: string }>>;
  readonly resourceSources: Readonly<Record<string, { readonly filePath: string; readonly sourceText: string }>>;
  readonly scenarioSources: Readonly<Record<string, { readonly filePath: string; readonly sourceText: string }>>;
  readonly views: readonly StagedExtractedView[];
}

export interface StagedCellModuleEntry {
  readonly filePath: string;
  readonly sourceText: string;
  readonly workerJsBytes: Uint8Array;
  readonly module: BuiltCellModule;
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
  readonly scenarios: readonly ScenarioSpec[];
}

export interface ThrashCheckResult {
  readonly blocked: boolean;
  readonly denial_count: number;
  readonly paused_until: number | null;
}

export interface SafeRetireMetrics {
  readonly queuedSignalsByCell: Readonly<Record<string, number>>;
  readonly pendingIoByCell: Readonly<Record<string, number>>;
}
