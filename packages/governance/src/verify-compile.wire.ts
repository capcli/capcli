import {
  DiagCode,
  type Diagnostic,
  type SourceArchive,
  type StagedBundleArtifact,
  type VerifyOptions,
  type VerifyStageResult,
  createDiagnostic,
  decodeUtf8Lossy,
  fromEntries,
  objectEntries,
  objectValues,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import ts from "typescript";
import { computeModuleComplexitiesCore, enforceLibCeilingsCore, enforceVerifyCeilingsCore } from "./ast-metrics.core.js";
import { checkCellAstPurityCore } from "./ast-purity.core.js";
import { inferCellRightsCore } from "./ast-rights.core.js";
import { validateExternalViewSpecCore } from "./external-view.core.js";
import { checkExternalViewProvidersCore } from "./graph-refs.core.js";
import { checkRegistryGraphDiagsCore } from "./registry-graph.core.js";
import { collectTypecheckSupportFiles, readDirectoryTsFiles } from "./staging.wire.js";
import { loadVerifiedTsLib } from "./ts-lib-cache.wire.js";
import { runTypecheckFilesCore } from "./ts-typecheck.core.js";
import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types.js";

export function runAstPurityStage(sources: StagedSourceTexts, options: VerifyOptions, startMs: number): VerifyStageResult {
  const diagnostics: readonly Diagnostic[] = [
    ...enforceLibCeilingsCore(sources.libFileLocs),
    ...objectValues(sources.libSources).flatMap((e) => checkCellAstPurityCore(e.file_path, e.source_text, options.sliceCell)),
    ...objectValues(sources.cellSources).flatMap((e) => checkCellAstPurityCore(e.file_path, e.source_text, options.sliceCell)),
    ...sources.cellSupportSources.flatMap((e) => checkCellAstPurityCore(e.file_path, e.source_text, options.sliceCell)),
    ...objectValues(sources.resourceSources).flatMap((e) => checkCellAstPurityCore(e.file_path, e.source_text)),
    ...objectValues(sources.externalViewSources).flatMap((e) => checkCellAstPurityCore(e.file_path, e.source_text)),
    ...objectValues(sources.scenarioSources).flatMap((e) => checkCellAstPurityCore(e.file_path, e.source_text)),
  ];
  return { stage: "ast_purity", ok: diagnostics.length === 0, duration_ms: nowMs() - startMs, diagnostics };
}

export function runCompileStage(
  stagingDir: string,
  sources: StagedSourceTexts,
  artifacts: ExtractedBundleArtifacts,
  options: VerifyOptions,
  startMs: number,
): { readonly stage: VerifyStageResult; readonly inferredRights: Readonly<Record<string, readonly string[]>> } {
  const results = objectEntries(artifacts.cellModules).map(([cellId, cellEntry]) => {
    const supportTexts = sources.cellSupportSources.filter((s) => s.cell_id === cellId).map((s) => s.source_text);
    const complexities = [cellEntry.source_text, ...supportTexts].flatMap(computeModuleComplexitiesCore);
    const ceilingDiags = enforceVerifyCeilingsCore(
      cellEntry.module.manifest,
      cellEntry.module.fixtures,
      complexities,
      cellEntry.workerJsBytes.byteLength,
      artifacts.systemManifest.limits.max_indexes,
    );
    const inferred = [...new Set([cellEntry.source_text, ...supportTexts].flatMap(inferCellRightsCore))].sort();
    return [cellId, { diagnostics: ceilingDiags, inferredRights: inferred }] as const;
  });
  const stagedFiles = { ...readDirectoryTsFiles(stagingDir), ...collectTypecheckSupportFiles(stagingDir, sources) };
  const explicitLib = options.tsLibDir !== undefined && options.tsLibDir.length > 0 ? options.tsLibDir : null;
  const bundle = loadVerifiedTsLib(explicitLib, ts.version);
  // Offline ExternalViewSpec validation: sim_mock vs row schema, zero
  // @secret in row/params, taint_policy, provider declared in
  // system.manifest.view_providers[]. No provider binary is spawned.
  const externalViewDiags = [
    ...objectValues(artifacts.externalViews).flatMap((spec) => validateExternalViewSpecCore(spec)),
    ...checkExternalViewProvidersCore(artifacts.externalViews, sources.systemManifest.view_providers),
  ];
  const diagnostics = [
    ...runTypecheckFilesCore(stagedFiles, bundle.files),
    ...results.flatMap(([, res]) => res.diagnostics),
    ...externalViewDiags,
  ];
  const inferredRights = fromEntries(results.map(([id, res]) => [id, res.inferredRights]));
  return {
    stage: { stage: "compile", ok: diagnostics.length === 0, duration_ms: nowMs() - startMs, diagnostics },
    inferredRights,
  };
}

const starterDriftDiags = (archive: SourceArchive, staged: StagedBundleArtifact): readonly Diagnostic[] => {
  const starter = archive.entries.find((e) => e.path === "contracts.d.ts");
  if (starter === undefined) return [];
  const text = decodeUtf8Lossy(starter.bytes);
  const normalize = (dts: string): string =>
    dts
      .replace(/import[^;]+;/, "")
      .replace(/export\s*\{\}\s*;/, "")
      .replace(/"([A-Za-z_$][A-Za-z0-9_$]*)"(\??:)/g, "$1$2")
      .replace(/;/g, "")
      .replace(/,([\]}])/g, "$1")
      .replace(/\(\{/g, "{")
      .replace(/\}\)/g, "}")
      .replace(/\(([A-Za-z_$][A-Za-z0-9_$]*)\)/g, "$1")
      .replace(/\s+/g, "");
  return normalize(text) === normalize(staged.contracts_dts)
    ? []
    : [
        createDiagnostic({
          code: DiagCode.E_VERIFY_COMPILE,
          remedy:
            "committed contracts.d.ts starter is stale vs generated contracts; regenerate it (capcli verify writes .capcli/worktree/contracts.d.ts) and commit the result",
          culprit: "cell",
        }),
      ];
};

/** Compile stage merged with registry-graph and starter-drift diagnostics. */
export function mergedCompileStageOf(
  archive: SourceArchive,
  staged: StagedBundleArtifact,
  options: VerifyOptions,
  compiled: ReturnType<typeof runCompileStage>,
): VerifyStageResult {
  const diagnostics = options.contractsOnly
    ? compiled.stage.diagnostics
    : [
        ...compiled.stage.diagnostics,
        ...checkRegistryGraphDiagsCore(staged, options.sliceCell, compiled.inferredRights),
        ...starterDriftDiags(archive, staged),
      ];
  return { stage: "compile", ok: diagnostics.length === 0, duration_ms: compiled.stage.duration_ms, diagnostics };
}
