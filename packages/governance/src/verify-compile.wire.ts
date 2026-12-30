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
import { parseTsSource } from "./ast-util.core.js";
import { validateExternalViewSpecCore } from "./external-view.core.js";
import { checkExternalViewProvidersCore } from "./graph-refs.core.js";
import { checkRegistryGraphDiagsCore } from "./registry-graph.core.js";
import { collectTypecheckSupportFiles, readDirectoryTsFiles } from "./staging.wire.js";
import { loadVerifiedTsLib } from "./ts-lib-cache.wire.js";
import { runTypecheckFilesCore } from "./ts-typecheck.core.js";
import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types.js";

interface ParsedStagedSources {
  readonly purity: readonly { readonly sf: ts.SourceFile; readonly sliced: boolean }[];
  readonly cellSupport: readonly { readonly cell_id: string; readonly sf: ts.SourceFile }[];
  readonly byPath: ReadonlyMap<string, ts.SourceFile>;
}

export function parseStagedSources(sources: StagedSourceTexts): ParsedStagedSources {
  const parse = (e: { readonly file_path: string; readonly source_text: string }): ts.SourceFile =>
    parseTsSource(e.file_path, e.source_text);
  const lib = objectValues(sources.libSources).map(parse);
  const cells = objectValues(sources.cellSources).map(parse);
  const cellSupport = sources.cellSupportSources.map((e) => ({ cell_id: e.cell_id, sf: parse(e) }));
  const resources = objectValues(sources.resourceSources).map(parse);
  const externalViews = objectValues(sources.externalViewSources).map(parse);
  const scenarios = objectValues(sources.scenarioSources).map(parse);
  const all = [...lib, ...cells, ...cellSupport.map((e) => e.sf), ...resources, ...externalViews, ...scenarios];
  return {
    purity: [
      ...[...lib, ...cells, ...cellSupport.map((e) => e.sf)].map((sf) => ({ sf, sliced: true })),
      ...[...resources, ...externalViews, ...scenarios].map((sf) => ({ sf, sliced: false })),
    ],
    cellSupport,
    byPath: new Map(all.map((sf) => [sf.fileName, sf])),
  };
}

export function runAstPurityStage(
  sources: StagedSourceTexts,
  parsed: ParsedStagedSources,
  options: VerifyOptions,
  startMs: number,
): VerifyStageResult {
  const diagnostics: readonly Diagnostic[] = [
    ...enforceLibCeilingsCore(sources.libFileLocs),
    ...parsed.purity.flatMap((e) => checkCellAstPurityCore(e.sf, e.sliced ? options.slice : undefined)),
  ];
  return { stage: "ast_purity", ok: diagnostics.length === 0, duration_ms: nowMs() - startMs, diagnostics };
}

interface CompileStageResult {
  readonly stage: VerifyStageResult;
  readonly inferredRights: Readonly<Record<string, readonly string[]>>;
}

export function runCompileStage(
  stagingDir: string,
  sources: StagedSourceTexts,
  parsed: ParsedStagedSources,
  artifacts: ExtractedBundleArtifacts,
  options: VerifyOptions,
  startMs: number,
): CompileStageResult {
  const results = objectEntries(artifacts.cellModules).map(([cellId, cellEntry]) => {
    const cellSf = parsed.byPath.get(cellEntry.file_path) ?? parseTsSource(cellEntry.file_path, cellEntry.source_text);
    const supportSfs = parsed.cellSupport.filter((s) => s.cell_id === cellId).map((s) => s.sf);
    const complexities = [cellSf, ...supportSfs].flatMap(computeModuleComplexitiesCore);
    const ceilingDiags = enforceVerifyCeilingsCore(
      cellEntry.module.manifest,
      cellEntry.module.fixtures,
      complexities,
      cellEntry.workerJsBytes.byteLength,
      artifacts.systemManifest.limits.max_indexes,
    );
    const inferred = [...new Set([cellSf, ...supportSfs].flatMap(inferCellRightsCore))].sort();
    return [cellId, { diagnostics: ceilingDiags, inferredRights: inferred }] as const;
  });
  const stagedFiles = { ...readDirectoryTsFiles(stagingDir), ...collectTypecheckSupportFiles(stagingDir, sources) };
  const explicitLib = options.tsLibDir !== undefined && options.tsLibDir.length > 0 ? options.tsLibDir : null;
  const bundle = loadVerifiedTsLib(explicitLib, ts.version);
  const externalViewDiags = [
    ...objectValues(artifacts.externalViews).flatMap((spec) => validateExternalViewSpecCore(spec)),
    ...checkExternalViewProvidersCore(artifacts.externalViews, sources.systemManifest.view_providers, Object.keys(artifacts.registryCells)),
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

export function mergedCompileStageOf(
  archive: SourceArchive,
  staged: StagedBundleArtifact,
  options: VerifyOptions,
  compiled: CompileStageResult,
): VerifyStageResult {
  const diagnostics = options.contracts_only
    ? compiled.stage.diagnostics
    : [
        ...compiled.stage.diagnostics,
        ...checkRegistryGraphDiagsCore(staged, options.slice, compiled.inferredRights),
        ...starterDriftDiags(archive, staged),
      ];
  return { stage: "compile", ok: diagnostics.length === 0, duration_ms: compiled.stage.duration_ms, diagnostics };
}
