import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { type BoundaryGraph, checkBoundariesInSourceFile } from "./gate/boundaries.core.js";
import { checkDuplicateCode } from "./gate/clones.core.js";
import { checkAllComments, checkSourceFileComments, collectDeclaredBinTargets } from "./gate/comments.wire.js";
import { checkContraLocks, checkTsconfigPaths } from "./gate/contra-locks.wire.js";
import { checkDedup6Locks } from "./gate/dedup6-locks.core.js";
import { checkDocsAndGateLocks } from "./gate/docs-check.wire.js";
import { checkLawInSourceFile } from "./gate/law-checks.core.js";
import { checkLayerContracts } from "./gate/layer-contracts.core.js";
import { checkLayerArchitecture, checkSuffixWhitelist, collectProductSrcFiles } from "./gate/layers.core.js";
import { checkOwners } from "./gate/owners.core.js";
import { renderPackageGraph } from "./gate/package-graph.wire.js";
import { type PureState, checkPureAndPolymorphism } from "./gate/pure-checks.core.js";
import { type QualityOpts, checkQualityInSourceFile } from "./gate/quality-checks.core.js";
import { formatBulkReport } from "./gate/report.core.js";
import {
  type PackageMetadata,
  checkCycles,
  checkDeclaredDepsMatchAst,
  checkPkgCyclesAndTiers,
  collectPackageMetadata,
  getJsonProp,
  parseJsonObject,
} from "./gate/scaffolds.wire.js";
import { checkSchemaSsot, collectSsotDefinitions } from "./gate/schema-ssot.core.js";
import { checkTestsInSourceFile } from "./gate/test-checks.core.js";
import { type TypeSafetyCache, checkTypesAndPromises } from "./gate/type-checks.core.js";
import { type GateIssue, relPosix } from "./gate/types.core.js";
import { ROOT_DIR, binCommand, foldCmdLine, loadBaseTsConfig } from "./shared.wire.js";

const SKIP_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", "dist", "coverage", ".turbo", ".capcli"]);

function isSkippedRelDir(rel: string): boolean {
  return rel === "docs" || rel.startsWith("docs/") || /^packages\/[^/]+\/assets(?:-src)?(?:\/|$)/.test(rel);
}

function collectFiles(rootDir: string, currentDir: string, out: string[], skipDir: (rel: string) => boolean): void {
  const entries = readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      const rel = relative(rootDir, fullPath).replaceAll("\\", "/");
      if (!skipDir(rel)) collectFiles(rootDir, fullPath, out, skipDir);
      continue;
    }
    if (entry.isFile()) out.push(fullPath);
  }
}

const isGeneratedAssetsDir = (rel: string): boolean => /^packages\/[^/]+\/assets(?:\/|$)/.test(rel);

function checkBunRuntime(issues: GateIssue[]): void {
  const bunVer = process.versions.bun;
  if (bunVer === undefined) {
    issues.push({ file: "package.json", line: 1, col: 1, rule: "bun-version-required", message: "must run under Bun >=1.4.4, not Node" });
    return;
  }
  const [majStr, minStr, patchStr] = bunVer.split(".");
  const major = Number(majStr ?? "0");
  const minor = Number(minStr ?? "0");
  const patch = Number(patchStr ?? "0");
  if (major < 1 || (major === 1 && (minor < 4 || (minor === 4 && patch < 4)))) {
    issues.push({ file: "package.json", line: 1, col: 1, rule: "bun-version-required", message: `Bun ${bunVer} requires >=1.4.4` });
  }
}

function checkKnipIgnoreOnlyScaffolds(rootDir: string, scaffoldDirs: ReadonlySet<string>, issues: GateIssue[]): void {
  const obj = parseJsonObject(join(rootDir, "knip.json"));
  const ignoreProp = obj !== null ? getJsonProp(obj, "ignore") : null;
  if (ignoreProp === null || !ts.isArrayLiteralExpression(ignoreProp)) return;
  for (const el of ignoreProp.elements) {
    if (!ts.isStringLiteral(el)) continue;
    const prefix = el.text.replace(/\/\*\*$/, "");
    if (!scaffoldDirs.has(prefix)) {
      issues.push({
        file: "knip.json",
        line: 1,
        col: 1,
        rule: "yagni-knip-lock",
        message: `knip ignore '${el.text}' lacks capcliScaffold: true`,
      });
    }
  }
}

function isVendoredSourceFile(sf: ts.SourceFile): boolean {
  return (
    sf.fileName.includes("/node_modules/") ||
    sf.fileName.includes("\\node_modules\\") ||
    sf.fileName.includes("/dist/") ||
    sf.fileName.includes("\\dist\\")
  );
}

interface GateContext {
  binTargets: ReadonlySet<string>;
  checker: ts.TypeChecker;
  typeCache: TypeSafetyCache;
  boundary: BoundaryGraph;
  pure: PureState;
  quality: QualityOpts;
}

function checkSourceFile(ctx: GateContext, rel: string, sf: ts.SourceFile, issues: GateIssue[]): void {
  checkSourceFileComments(sf, rel, issues, ctx.binTargets);
  checkLawInSourceFile(sf, rel, ctx.checker, issues);
  checkLayerContracts(sf, ctx.boundary.rootDir, rel, ctx.checker, issues);
  checkTypesAndPromises(sf, rel, ctx.checker, ctx.typeCache, issues);
  checkBoundariesInSourceFile(sf, rel, ctx.checker, ctx.boundary, issues);
  checkQualityInSourceFile(sf, rel, ctx.quality, issues);
  checkPureAndPolymorphism(sf, rel, ctx.pure, issues);
  checkTestsInSourceFile(sf, rel, issues);
}

function runPreEmitDiagnostics(rootDir: string, program: ts.Program, issues: GateIssue[]): void {
  for (const diag of ts.getPreEmitDiagnostics(program)) {
    const file = diag.file !== undefined ? relative(rootDir, diag.file.fileName).replaceAll("\\", "/") : "tsconfig.base.json";
    if (isSkippedRelDir(file)) continue;
    const pos =
      diag.file !== undefined && diag.start !== undefined ? diag.file.getLineAndCharacterOfPosition(diag.start) : { line: 0, character: 0 };
    issues.push({
      file,
      line: pos.line + 1,
      col: pos.character + 1,
      rule: `ts-${diag.code}`,
      message: ts.flattenDiagnosticMessageText(diag.messageText, " "),
    });
  }
}

function spawnCheckOutput(rootDir: string, cmd: readonly string[]): string | null {
  try {
    const proc = Bun.spawnSync(foldCmdLine(cmd), { cwd: rootDir, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode === 0) return null;
    return `${proc.stdout.toString()}${proc.stderr.toString()}`.trim();
  } catch (error) {
    return `spawn failed: ${cmd.join(" ")}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function runPackageGraphCheck(rootDir: string, programSfs: ReadonlyMap<string, ts.SourceFile>, issues: GateIssue[]): void {
  if (process.env["CI"] === undefined || process.env["CI"] === "") return;
  const outPath = join(rootDir, "docs", "package-graph.md");
  const current = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
  if (current !== renderPackageGraph(rootDir, programSfs))
    issues.push({
      file: "docs/package-graph.md",
      line: 1,
      col: 1,
      rule: "package-graph-stale",
      message: "docs/package-graph.md is stale; run bun run scripts/gate/package-graph.wire.ts",
    });
}

function runKnipCheck(rootDir: string, issues: GateIssue[]): void {
  const knipCmd = binCommand(join(rootDir, "node_modules", ".bin"), "knip");
  const out = spawnCheckOutput(rootDir, [...knipCmd, "--reporter", "compact"]);
  if (out === null) return;
  for (const line of out.split("\n").filter((l) => l.length > 0)) {
    issues.push({ file: "knip.json", line: 1, col: 1, rule: "knip-dead-code", message: line });
  }
}

function runProgramChecks(
  rootDir: string,
  allFiles: readonly string[],
  meta: PackageMetadata,
  issues: GateIssue[],
): { tsFileCount: number; programSfs: Map<string, ts.SourceFile> } {
  const parsed = loadBaseTsConfig(rootDir);
  const kvIndexExample = join(rootDir, "packages", "ext-sdk", "examples", "kv-index.ext.ts");
  if (existsSync(join(rootDir, "packages", "ext-sdk", "package.json"))) {
    const extSdkIssue = (message: string): void => {
      issues.push({ file: "packages/ext-sdk/examples/kv-index.ext.ts", line: 1, col: 1, rule: "ext-sdk-example", message });
    };
    if (!existsSync(kvIndexExample)) extSdkIssue("canonical kv-index.ext.ts example is missing");
    else if (!parsed.fileNames.some((fileName) => resolve(fileName) === resolve(kvIndexExample)))
      extSdkIssue("kv-index.ext.ts is outside the gate type-check program; keep it covered by tsconfig.base include");
  }
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  runPreEmitDiagnostics(rootDir, program, issues);
  const checker = program.getTypeChecker();
  const activeSfs: { rel: string; sf: ts.SourceFile }[] = [];
  for (const sf of program.getSourceFiles()) {
    const rel = relPosix(rootDir, sf.fileName);
    if (!isVendoredSourceFile(sf) && !isSkippedRelDir(rel)) activeSfs.push({ rel, sf });
  }
  const ssot = collectSsotDefinitions(activeSfs);
  const ctx: GateContext = {
    binTargets: collectDeclaredBinTargets(rootDir, allFiles),
    checker,
    typeCache: new Map<ts.Type, "any" | "clean">(),
    boundary: { rootDir, edges: new Map(), pkgEdges: meta.pkgEdges, pkgExports: meta.pkgExports, astPkgEdges: new Map() },
    pure: { rootDir, checker },
    quality: { scaffoldDirs: meta.scaffoldDirs, ssotCodes: ssot.codes, ssotConstants: ssot.constants },
  };
  for (const { rel, sf } of activeSfs) {
    checkSourceFile(ctx, rel, sf, issues);
  }
  checkCycles(ctx.boundary.edges, issues);
  checkPkgCyclesAndTiers(ctx.boundary.pkgEdges, issues);
  checkLayerArchitecture(collectProductSrcFiles(rootDir, allFiles), ctx.boundary.edges, issues);
  checkDuplicateCode(activeSfs, issues);
  checkSchemaSsot(activeSfs, issues);
  checkOwners(activeSfs, issues);
  checkContraLocks(activeSfs, checker, issues);
  checkDedup6Locks(activeSfs, checker, issues);
  checkTsconfigPaths(rootDir, issues);
  checkDeclaredDepsMatchAst(meta, ctx.boundary.astPkgEdges, issues);
  return { tsFileCount: parsed.fileNames.length, programSfs: new Map(activeSfs.map((entry) => [entry.rel, entry.sf])) };
}

function reportIssues(issues: readonly GateIssue[], full = false): void {
  if (issues.length === 0) return;
  if (full) {
    for (const issue of issues) console.error(`${issue.file}:${issue.line}:${issue.col} [${issue.rule}] ${issue.message}`);
    return;
  }
  console.error(formatBulkReport(issues));
}

function runGate(): number {
  const rootDir = ROOT_DIR;
  process.chdir(rootDir);
  const strictMode = process.argv.includes("--strict");
  const fullMode = process.argv.includes("--full");
  const allFiles: string[] = [];
  collectFiles(rootDir, rootDir, allFiles, isSkippedRelDir);
  const issues: GateIssue[] = [];
  checkBunRuntime(issues);
  const everyFile: string[] = [];
  collectFiles(rootDir, rootDir, everyFile, isGeneratedAssetsDir);
  checkSuffixWhitelist(rootDir, everyFile, issues);
  const meta = collectPackageMetadata(rootDir, allFiles, strictMode, issues);
  checkKnipIgnoreOnlyScaffolds(rootDir, meta.scaffoldDirs, issues);
  const { tsFileCount, programSfs } = runProgramChecks(rootDir, allFiles, meta, issues);
  checkAllComments(rootDir, everyFile, issues, programSfs);
  checkDocsAndGateLocks(rootDir, programSfs, issues);
  runPackageGraphCheck(rootDir, programSfs, issues);
  runKnipCheck(rootDir, issues);
  const errors = issues.filter((issue) => issue.severity !== "warn");
  const warnings = issues.length - errors.length;
  if (issues.length > 0) reportIssues(issues, fullMode);
  if (errors.length > 0) return 1;
  console.log(`GATE OK ${tsFileCount}ts ${allFiles.length}f ${warnings} warning(s)`);
  return 0;
}

process.exit(runGate());
