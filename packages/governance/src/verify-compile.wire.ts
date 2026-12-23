import {
  DiagCode,
  type Diagnostic,
  type VerifyOptions,
  type VerifyStageResult,
  assertManifestHashesCore,
  createCapcliError,
  fromEntries,
  objectEntries,
  objectValues,
  parseManifestAnchorCore,
} from "@capcli/protocol";
import { nowMs, verifyAnchoredDirectory } from "@capcli/runtime";
import ts from "typescript";
import { computeModuleComplexitiesCore, enforceLibCeilingsCore, enforceVerifyCeilingsCore } from "./ast-metrics.core.js";
import { checkCellAstPurityCore } from "./ast-purity.core.js";
import { inferCellRightsCore } from "./ast-rights.core.js";
import { collectTypecheckSupportFiles, readDirectoryTsFilesAdapter } from "./staging.adapter.js";
import { TS_LIB_MANIFEST_SHA256 } from "./ts-lib-anchor.core.js";
import { readTsLibBundleAdapter, resolveTsLibDirAdapter } from "./ts-lib-cache.adapter.js";
import { runTypecheckFilesCore } from "./ts-typecheck.core.js";
import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types.js";

export function runAstPurityStage(sources: StagedSourceTexts, options: VerifyOptions): VerifyStageResult {
  const start = nowMs();
  const diagnostics: readonly Diagnostic[] = [
    ...enforceLibCeilingsCore(sources.libFileLocs),
    ...objectValues(sources.libSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText, options.sliceCell)),
    ...objectValues(sources.cellSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText, options.sliceCell)),
    ...sources.cellSupportSources.flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText, options.sliceCell)),
    ...objectValues(sources.resourceSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText)),
    ...objectValues(sources.scenarioSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText)),
  ];
  return { stage: "ast_purity", ok: diagnostics.length === 0, duration_ms: nowMs() - start, diagnostics };
}
export function runCompileStage(
  stagingDir: string,
  sources: StagedSourceTexts,
  artifacts: ExtractedBundleArtifacts,
  options: VerifyOptions,
): { readonly stage: VerifyStageResult; readonly inferredRights: Readonly<Record<string, readonly string[]>> } {
  const start = nowMs();
  const results = objectEntries(artifacts.cellModules).map(([cellId, cellEntry]) => {
    const supportTexts = sources.cellSupportSources.filter((s) => s.cellId === cellId).map((s) => s.sourceText);
    const complexities = [cellEntry.sourceText, ...supportTexts].flatMap(computeModuleComplexitiesCore);
    const ceilingDiags = enforceVerifyCeilingsCore(
      cellEntry.module.manifest,
      cellEntry.module.fixtures,
      complexities,
      cellEntry.workerJsBytes.byteLength,
      artifacts.systemManifest.limits.max_indexes,
    );
    const inferred = [...new Set([cellEntry.sourceText, ...supportTexts].flatMap(inferCellRightsCore))].sort();
    return [cellId, { diagnostics: ceilingDiags, inferredRights: inferred }] as const;
  });
  const stagedFiles = { ...readDirectoryTsFilesAdapter(stagingDir), ...collectTypecheckSupportFiles(stagingDir, sources) };
  const explicitLib = options.tsLibDir !== undefined && options.tsLibDir.length > 0 ? options.tsLibDir : null;
  const tsLibDir = explicitLib ?? resolveTsLibDirAdapter();
  const bundle = readTsLibBundleAdapter(tsLibDir);
  if (bundle.manifestText === null || bundle.manifestSha256 === null)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "ts-lib dir has no manifest.json", culprit: "engine" });
  if (explicitLib === null) {
    verifyAnchoredDirectory(tsLibDir, TS_LIB_MANIFEST_SHA256, ts.version);
  } else {
    const manifest = parseManifestAnchorCore(bundle.manifestText, { label: "ts-lib", filePattern: /^lib.*\.d\.ts$/ });
    assertManifestHashesCore(manifest, bundle.fileHashes, ts.version);
  }
  const diagnostics = [...runTypecheckFilesCore(stagedFiles, bundle.files), ...results.flatMap(([, res]) => res.diagnostics)];
  const inferredRights = fromEntries(results.map(([id, res]) => [id, res.inferredRights]));
  return {
    stage: { stage: "compile", ok: diagnostics.length === 0, duration_ms: nowMs() - start, diagnostics },
    inferredRights,
  };
}
