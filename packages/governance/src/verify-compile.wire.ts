import {
  DiagCode,
  type Diagnostic,
  type SourceArchive,
  type StagedBundleArtifact,
  type VerifyOptions,
  type VerifyStageResult,
  cmpLex,
  createDiagnostic,
  decodeUtf8Lossy,
  dirOfPath,
  failCore,
  fromEntries,
  joinPosix,
  normPosix,
  objectEntries,
  objectValues,
} from "@capcli/protocol";
import {
  joinPath,
  nowMs,
  pathExists,
  readDirNames,
  readFileBytes,
  readOptionalTextFile,
  resolveAnchoredAssetsDir,
  sha256Bytes,
  sha256Hex,
  verifyAnchoredDirectory,
} from "@capcli/runtime";
import ts from "typescript";
import { checkCellAstPurityCore } from "./ast-purity.core.js";
import {
  computeModuleComplexitiesCore,
  enforceLibCeilingsCore,
  enforceModuleLibCeilingsCore,
  enforceVerifyCeilingsCore,
  inferCellRightsCore,
  parseTsSource,
} from "./ast.core.js";
import { emitContractsDtsCore } from "./bundle.core.js";
import { checkExternalViewProvidersCore, checkRegistryGraphDiagsCore } from "./graph.core.js";
import { buildModuleIndexCore, checkModuleScopeCore, classifyModulePathCore, diagCore } from "./modules.core.js";
import { collectTypecheckSupportFiles, readDirectoryTsFiles } from "./staging.wire.js";
import { validateExternalViewSpecCore } from "./verify-views.wire.js";
import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types.js";

export const TS_LIB_MANIFEST_SHA256 = "4f5cf5a145a56e5dcb2a2df9ef0345cda17fa1123a796de434462d0fd36e60eb" as const;

const anchoredTsLibDir = (expectedVersion?: string): string =>
  resolveAnchoredAssetsDir({
    moduleUrl: import.meta.url,
    packageAssetsRelPath: "../assets/ts-lib",
    exeAssetsRelPath: "assets/ts-lib",
    expectedManifestSha256: TS_LIB_MANIFEST_SHA256,
    expected_version: expectedVersion,
    label: "bundled ts-lib",
    requiredFiles: ["lib.d.ts"],
  });

export const resolveTsLibDir = (): string => anchoredTsLibDir();

interface TsLibBundle {
  readonly files: Readonly<Record<string, string>>;
  readonly manifestText: string | null;
  readonly fileHashes: Readonly<Record<string, string>>;
}

export const readTsLibBundle = (tsLibDir: string): TsLibBundle => {
  if (!pathExists(tsLibDir))
    failCore(
      DiagCode.E_IO_UPSTREAM,
      `bundled ts-lib assets missing at ${tsLibDir}; run \`bun run build\` from the repo root to generate them (a published install ships them under assets/ts-lib; reinstall @capcli/governance if they are absent)`,
      "engine",
    );
  const names = readDirNames(tsLibDir)
    .filter((f) => f.startsWith("lib") && f.endsWith(".d.ts"))
    .sort(cmpLex);
  const bytesByName = fromEntries(names.map((f) => [f, readFileBytes(joinPath(tsLibDir, f))]));
  return {
    files: fromEntries(objectEntries(bytesByName).map(([name, bytes]) => [name, decodeUtf8Lossy(bytes)])),
    manifestText: readOptionalTextFile(joinPath(tsLibDir, "manifest.json")),
    fileHashes: fromEntries(objectEntries(bytesByName).map(([name, bytes]) => [name, sha256Bytes(bytes)])),
  };
};

const loadVerifiedTsLib = (explicitLib: string | null, tsVersion: string): TsLibBundle => {
  const tsLibDir = explicitLib ?? anchoredTsLibDir(tsVersion);
  const bundle = readTsLibBundle(tsLibDir);
  if (bundle.manifestText === null)
    failCore(
      DiagCode.E_SCHEMA_DRIFT,
      `ts-lib dir ${tsLibDir} has no manifest.json; run \`bun run build\` from the repo root to generate the bundled ts-lib assets, or point the ts-lib option at a complete anchored ts-lib directory`,
      "engine",
    );
  if (explicitLib !== null) verifyAnchoredDirectory(tsLibDir, sha256Hex(bundle.manifestText), tsVersion);
  return bundle;
};

const PKG_ENTRY_MAP: Readonly<Record<string, readonly string[]>> = {
  "@capcli/sdk": [
    ".capcli/worktree/sdk/index.d.ts",
    "node_modules/@capcli/sdk/dist/index.d.ts",
    ".capcli/worktree/sdk/index.ts",
    "node_modules/@capcli/sdk/src/index.ts",
  ],
  "@capcli/protocol": [
    ".capcli/worktree/protocol/index.d.ts",
    "node_modules/@capcli/protocol/dist/index.d.ts",
    ".capcli/worktree/protocol/index.ts",
    "node_modules/@capcli/protocol/src/index.ts",
  ],
  "@capcli/wire": [
    ".capcli/worktree/wire/index.d.ts",
    "node_modules/@capcli/wire/dist/index.d.ts",
    ".capcli/worktree/wire/index.ts",
    "node_modules/@capcli/wire/src/index.ts",
  ],
  "@capcli/ext-sdk": [
    ".capcli/worktree/ext-sdk/index.d.ts",
    "node_modules/@capcli/ext-sdk/dist/index.d.ts",
    ".capcli/worktree/ext-sdk/index.ts",
    "node_modules/@capcli/ext-sdk/src/index.ts",
  ],
};

const baseOf = (p: string): string => {
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
};

export function runTypecheckFilesCore(
  stagedFiles: Readonly<Record<string, string>>,
  tsLibFiles: Readonly<Record<string, string>>,
): readonly Diagnostic[] {
  const files = new Map<string, string>();
  for (const [k, v] of objectEntries(stagedFiles)) files.set(normPosix(k), v);
  for (const [k, v] of objectEntries(tsLibFiles)) {
    const n = normPosix(k);
    files.set(n, v);
    files.set(baseOf(n), v);
  }
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noImplicitAny: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
  };
  const resolveLocal = (base: string, spec: string): string | undefined => {
    const stem = joinPosix(base, spec);
    const noJs = stem.endsWith(".js") ? stem.slice(0, -3) : stem;
    return [stem, `${noJs}.ts`, `${noJs}.d.ts`, `${stem}/index.ts`, `${stem}/index.d.ts`].find((c) => files.has(c));
  };
  const host: ts.CompilerHost = {
    getSourceFile: (fileName, lang) => {
      const txt = files.get(normPosix(fileName));
      return txt === undefined ? undefined : ts.createSourceFile(fileName, txt, lang, true);
    },
    writeFile: () => undefined,
    getCurrentDirectory: () => "",
    getDirectories: () => [],
    fileExists: (fileName) => files.has(normPosix(fileName)),
    readFile: (fileName) => files.get(normPosix(fileName)),
    getCanonicalFileName: (fileName) => normPosix(fileName),
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    getDefaultLibFileName: (opts) => ts.getDefaultLibFileName(opts),
    resolveModuleNames: (names, containingFile) =>
      names.map((name) => {
        const pkgHit = PKG_ENTRY_MAP[name]?.find((c) => files.has(c));
        const hit =
          pkgHit ??
          (name.startsWith("./") || name.startsWith("../") ? resolveLocal(dirOfPath(normPosix(containingFile)), name) : undefined);
        return hit === undefined
          ? undefined
          : {
              resolvedFileName: hit,
              isExternalLibraryImport: false,
              extension: hit.endsWith(".d.ts") ? ts.Extension.Dts : ts.Extension.Ts,
            };
      }),
  };
  const roots = Object.keys(stagedFiles)
    .map(normPosix)
    .filter(
      (f) =>
        (f.endsWith(".ts") && !f.endsWith(".d.ts") && !f.includes(".capcli/worktree/") && !f.startsWith("node_modules/")) ||
        f === ".capcli/worktree/contracts.d.ts" ||
        f === ".capcli/worktree/sdk-ambient.d.ts",
    );
  const program = ts.createProgram(roots, options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
    const span =
      d.file !== undefined && d.start !== undefined
        ? (() => {
            const pos = d.file.getLineAndCharacterOfPosition(d.start);
            return { file: d.file.fileName, line: pos.line + 1, col: pos.character + 1 };
          })()
        : undefined;
    return diagCore(DiagCode.E_VERIFY_COMPILE, msg, { span });
  });
}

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
  const explicitLib = options.ts_lib_dir !== undefined && options.ts_lib_dir.length > 0 ? options.ts_lib_dir : null;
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
