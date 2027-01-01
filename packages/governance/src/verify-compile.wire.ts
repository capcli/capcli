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
import {
  computeModuleComplexitiesCore,
  enforceLibCeilingsCore,
  enforceModuleLibCeilingsCore,
  enforceVerifyCeilingsCore,
} from "./ast-metrics.core.js";
import { checkCellAstPurityCore } from "./ast-purity.core.js";
import { inferCellRightsCore } from "./ast-rights.core.js";
import { parseTsSource } from "./ast-util.core.js";
import { emitContractsDtsCore } from "./contracts-dts.core.js";
import { validateExternalViewSpecCore } from "./external-view.core.js";
import { checkExternalViewProvidersCore } from "./graph-refs.core.js";
import { buildModuleIndexCore, checkModuleScopeCore, classifyModulePathCore } from "./modules.core.js";
import { checkRegistryGraphDiagsCore } from "./registry-graph.core.js";
import { collectTypecheckSupportFiles, readDirectoryTsFiles } from "./staging.wire.js";
import { loadVerifiedTsLib } from "./ts-lib-cache.wire.js";
import { runTypecheckFilesCore } from "./ts-typecheck.core.js";
import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types.js";

interface ParsedStagedSources {
  readonly purity: readonly { readonly sf: ts.SourceFile; readonly sliced: boolean; readonly owner: string | undefined }[];
  readonly cellSupport: readonly { readonly cell_id: string; readonly sf: ts.SourceFile }[];
  readonly byPath: ReadonlyMap<string, ts.SourceFile>;
}

export function parseStagedSources(sources: StagedSourceTexts): ParsedStagedSources {
  const parse = (e: {
    readonly file_path: string;
    readonly source_text: string;
    readonly module_id?: string | undefined;
  }): { readonly sf: ts.SourceFile; readonly owner: string | undefined } => ({
    sf: parseTsSource(e.file_path, e.source_text),
    owner: e.module_id,
  });
  const lib = objectValues(sources.libSources).map(parse);
  const cells = objectValues(sources.cellSources).map(parse);
  const cellSupport = sources.cellSupportSources.map((e) => ({ cell_id: e.cell_id, ...parse(e) }));
  const resources = objectValues(sources.resourceSources).map(parse);
  const externalViews = objectValues(sources.externalViewSources).map(parse);
  const scenarios = objectValues(sources.scenarioSources).map(parse);
  const all = [...lib, ...cells, ...cellSupport, ...resources, ...externalViews, ...scenarios];
  return {
    purity: [
      ...[...lib, ...cells, ...cellSupport].map((e) => ({ sf: e.sf, sliced: true, owner: e.owner })),
      ...[...resources, ...externalViews, ...scenarios].map((e) => ({ sf: e.sf, sliced: false, owner: e.owner })),
    ],
    cellSupport: cellSupport.map((e) => ({ cell_id: e.cell_id, sf: e.sf })),
    byPath: new Map(all.map((e) => [e.sf.fileName, e.sf])),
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
    ...enforceModuleLibCeilingsCore(sources.moduleLibFileLocs),
    ...parsed.purity.flatMap((e) =>
      checkCellAstPurityCore(e.sf, e.sliced ? options.slice : undefined, {
        modules: sources.systemManifest.modules,
        owner: e.owner,
      }),
    ),
  ];
  return { stage: "ast_purity", ok: diagnostics.length === 0, duration_ms: nowMs() - startMs, diagnostics };
}

interface CompileStageResult {
  readonly stage: VerifyStageResult;
  readonly inferredRights: Readonly<Record<string, readonly string[]>>;
}

const typecheckPrograms = (
  stagedFiles: Readonly<Record<string, string>>,
  staged: StagedBundleArtifact,
  artifacts: ExtractedBundleArtifacts,
  options: VerifyOptions,
): readonly Readonly<Record<string, string>>[] => {
  const modules = artifacts.systemManifest.modules ?? [];
  if (modules.length === 0) return [stagedFiles];
  const shared: Record<string, string> = {};
  const rootFiles: Record<string, string> = {};
  const moduleFiles = new Map<string, Record<string, string>>(modules.map((entry) => [entry.id, {}]));
  for (const [path, text] of objectEntries(stagedFiles)) {
    if (path.startsWith("node_modules/") || path === ".capcli/worktree/sdk-ambient.d.ts") {
      shared[path] = text;
      continue;
    }
    if (path === ".capcli/worktree/contracts.d.ts") continue;
    const classified = classifyModulePathCore(path);
    if (classified === null) {
      rootFiles[path] = text;
      continue;
    }
    if (!classified.source) continue;
    const bucket = moduleFiles.get(classified.module_id);
    if (bucket !== undefined) bucket[path] = text;
  }
  const sliceModule = options.slice !== undefined && moduleFiles.has(options.slice) ? options.slice : undefined;
  const programs: Readonly<Record<string, string>>[] = [];
  if (sliceModule === undefined) programs.push({ ...shared, ...rootFiles, ".capcli/worktree/contracts.d.ts": staged.contracts_dts });
  for (const entry of modules) {
    if (sliceModule !== undefined && entry.id !== sliceModule) continue;
    programs.push({
      ...shared,
      ...(moduleFiles.get(entry.id) ?? {}),
      ".capcli/worktree/contracts.d.ts": emitContractsDtsCore(staged.registry, { kind: "module", module_id: entry.id }, modules),
    });
  }
  return programs;
};

export function runCompileStage(
  stagingDir: string,
  sources: StagedSourceTexts,
  parsed: ParsedStagedSources,
  artifacts: ExtractedBundleArtifacts,
  staged: StagedBundleArtifact,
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
    ...typecheckPrograms(stagedFiles, staged, artifacts, options).flatMap((program) => runTypecheckFilesCore(program, bundle.files)),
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
  artifacts: ExtractedBundleArtifacts,
): VerifyStageResult {
  const diagnostics = options.contracts_only
    ? compiled.stage.diagnostics
    : [
        ...compiled.stage.diagnostics,
        ...checkRegistryGraphDiagsCore(staged, options.slice, compiled.inferredRights),
        ...checkModuleScopeCore(buildModuleIndexCore(artifacts.systemManifest.modules), staged.registry, artifacts.resourceOwners),
        ...starterDriftDiags(archive, staged),
      ];
  return { stage: "compile", ok: diagnostics.length === 0, duration_ms: compiled.stage.duration_ms, diagnostics };
}
