import type { Diagnostic, RegistryJson } from "@capcli/protocol";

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
}
