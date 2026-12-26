import {
  DiagCode,
  type Diagnostic,
  type SourceArchive,
  type StagedBundleArtifact,
  type VerifyOptions,
  type VerifyStageResult,
  createCapcliError,
  createDiagnostic,
  decodeUtf8Lossy,
  fromEntries,
  objectEntries,
  objectValues,
} from "@capcli/protocol";
import { nowMs, sha256Hex, verifyAnchoredDirectory } from "@capcli/runtime";
import ts from "typescript";
import { computeModuleComplexitiesCore, enforceLibCeilingsCore, enforceVerifyCeilingsCore } from "./ast-metrics.core.js";
import { checkCellAstPurityCore } from "./ast-purity.core.js";
import { inferCellRightsCore } from "./ast-rights.core.js";
import { checkRegistryGraphDiagsCore } from "./registry-graph.core.js";
import { collectTypecheckSupportFiles, readDirectoryTsFiles } from "./staging.wire.js";
import { TS_LIB_MANIFEST_SHA256 } from "./ts-lib-anchor.core.js";
import { readTsLibBundle, resolveTsLibDir } from "./ts-lib-cache.wire.js";
import { runTypecheckFilesCore } from "./ts-typecheck.core.js";
import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types.js";

export function runAstPurityStage(sources: StagedSourceTexts, options: VerifyOptions, startMs: number): VerifyStageResult {
  const diagnostics: readonly Diagnostic[] = [
    ...enforceLibCeilingsCore(sources.libFileLocs),
    ...objectValues(sources.libSources).flatMap((e) => checkCellAstPurityCore(e.file_path, e.source_text, options.sliceCell)),
    ...objectValues(sources.cellSources).flatMap((e) => checkCellAstPurityCore(e.file_path, e.source_text, options.sliceCell)),
    ...sources.cellSupportSources.flatMap((e) => checkCellAstPurityCore(e.file_path, e.source_text, options.sliceCell)),
    ...objectValues(sources.resourceSources).flatMap((e) => checkCellAstPurityCore(e.file_path, e.source_text)),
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
  const tsLibDir = explicitLib ?? resolveTsLibDir();
  const bundle = readTsLibBundle(tsLibDir);
  if (bundle.manifestText === null)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `ts-lib dir ${tsLibDir} has no manifest.json; run \`bun run build\` from the repo root to generate the bundled ts-lib assets, or point the ts-lib option at a complete anchored ts-lib directory`,
      culprit: "engine",
    });
  // Single anchored-directory verification for both the bundled lib (pinned
  // manifest hash) and an explicit lib dir (its own manifest hash).
  verifyAnchoredDirectory(tsLibDir, explicitLib === null ? TS_LIB_MANIFEST_SHA256 : sha256Hex(bundle.manifestText), ts.version);
  const diagnostics = [...runTypecheckFilesCore(stagedFiles, bundle.files), ...results.flatMap(([, res]) => res.diagnostics)];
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
