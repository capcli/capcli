import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { type BoundaryGraph, checkBoundariesInSourceFile } from "./gate/boundaries.js";
import { checkDuplicateCode } from "./gate/clones.js";
import { checkExtraTsComments, checkNonTsComments, checkSourceFileComments, fixRepoComments } from "./gate/comments.js";
import { checkLayerContracts } from "./gate/layer-contracts.js";
import { checkLayerArchitecture, collectProductSrcFiles } from "./gate/layers.js";
import { checkOwnersAndRequiredEdges } from "./gate/owners.js";
import { type PureState, checkPureAndPolymorphism, reportCrossFileBagMutations, reportMultiFileUnionSwitches } from "./gate/pure-checks.js";
import { type QualityOpts, checkQualityInSourceFile } from "./gate/quality-checks.js";
import { formatBulkReport } from "./gate/report.js";
import {
  type PackageMetadata,
  checkCycles,
  checkPkgCyclesAndTiers,
  collectPackageMetadata,
  getJsonProp,
  parseJsonObject,
} from "./gate/scaffolds.js";
import { checkSchemaSsot, collectSsotDefinitions } from "./gate/schema-ssot.js";
import { checkTestsInSourceFile } from "./gate/test-checks.js";
import { type TypeSafetyCache, checkTypesAndPromises } from "./gate/type-checks.js";
import type { GateIssue } from "./gate/types.js";
import { loadBaseTsConfig } from "./shared.js";

const SKIP_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", "dist", "coverage", ".turbo", ".capcli"]);

function isSkippedRelDir(rel: string): boolean {
  return rel === "docs" || rel.startsWith("docs/") || /^packages\/[^/]+\/assets(?:\/|$)/.test(rel);
}

function collectFiles(rootDir: string, currentDir: string, out: string[]): void {
  const entries = readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      const rel = relative(rootDir, fullPath).replaceAll("\\", "/");
      if (isSkippedRelDir(rel)) continue;
      collectFiles(rootDir, fullPath, out);
      continue;
    }
    if (entry.isFile()) out.push(fullPath);
  }
}

function checkBunRuntime(issues: GateIssue[]): void {
  const bunVer = process.versions.bun;
  if (bunVer === undefined) {
    issues.push({ file: "package.json", line: 1, col: 1, rule: "bun-version-required", message: "must run under Bun >=1.2.15, not Node" });
    return;
  }
  const [majStr, minStr, patchStr] = bunVer.split(".");
  const major = Number(majStr ?? "0");
  const minor = Number(minStr ?? "0");
  const patch = Number(patchStr ?? "0");
  if (major < 1 || (major === 1 && (minor < 2 || (minor === 2 && patch < 15)))) {
    issues.push({ file: "package.json", line: 1, col: 1, rule: "bun-version-required", message: `Bun ${bunVer} requires >=1.2.15` });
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
  checker: ts.TypeChecker;
  typeCache: TypeSafetyCache;
  boundary: BoundaryGraph;
  pure: PureState;
  quality: QualityOpts;
}

function checkSourceFile(ctx: GateContext, rel: string, sf: ts.SourceFile, issues: GateIssue[]): void {
  checkSourceFileComments(sf, rel, issues);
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

function runKnipCheck(rootDir: string, issues: GateIssue[]): void {
  const proc = Bun.spawnSync(["bunx", "--no-install", "knip", "--reporter", "compact"], { cwd: rootDir, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode === 0) return;
  const out = `${proc.stdout.toString()}${proc.stderr.toString()}`.trim();
  for (const line of out.split("\n").filter((l) => l.length > 0)) {
    issues.push({ file: "knip.json", line: 1, col: 1, rule: "knip-dead-code", message: line });
  }
}

function runProgramChecks(rootDir: string, allFiles: readonly string[], meta: PackageMetadata, issues: GateIssue[]): number {
  const parsed = loadBaseTsConfig(rootDir);
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  runPreEmitDiagnostics(rootDir, program, issues);
  const checker = program.getTypeChecker();
  const activeSfs: { rel: string; sf: ts.SourceFile }[] = [];
  for (const sf of program.getSourceFiles()) {
    const rel = relative(rootDir, sf.fileName).replaceAll("\\", "/");
    if (!isVendoredSourceFile(sf) && !isSkippedRelDir(rel)) activeSfs.push({ rel, sf });
  }
  const ssot = collectSsotDefinitions(activeSfs);
  const ctx: GateContext = {
    checker,
    typeCache: new Map<ts.Type, "any" | "unknown" | "clean">(),
    boundary: { rootDir, edges: new Map(), pkgEdges: meta.pkgEdges, pkgExports: meta.pkgExports },
    pure: { rootDir, checker, unionSwitches: new Map(), bagMutations: new Map() },
    quality: { scaffoldDirs: meta.scaffoldDirs, ssotCodes: ssot.codes, ssotConstants: ssot.constants },
  };
  const checkedRelPaths = new Set<string>();
  for (const { rel, sf } of activeSfs) {
    checkedRelPaths.add(rel);
    checkSourceFile(ctx, rel, sf, issues);
  }
  checkExtraTsComments(rootDir, allFiles, checkedRelPaths, issues);
  checkCycles(ctx.boundary.edges, issues);
  checkPkgCyclesAndTiers(ctx.boundary.pkgEdges, issues);
  checkLayerArchitecture(collectProductSrcFiles(rootDir, allFiles), ctx.boundary.edges, issues);
  reportMultiFileUnionSwitches(ctx.pure.unionSwitches, issues);
  reportCrossFileBagMutations(ctx.pure.bagMutations, issues);
  checkDuplicateCode(activeSfs, issues);
  checkSchemaSsot(activeSfs, issues);
  checkOwnersAndRequiredEdges(activeSfs, ctx.boundary.edges, issues);
  return parsed.fileNames.length;
}

function reportIssues(issues: readonly GateIssue[], full = false): void {
  if (issues.length === 0) return;
  if (full) {
    for (const issue of issues) console.error(`${issue.file}:${issue.line}:${issue.col} [${issue.rule}] ${issue.message}`);
    return;
  }
  console.error(formatBulkReport(issues));
}

function runFixCommentsMode(rootDir: string, allFiles: readonly string[], issues: GateIssue[], full: boolean): number {
  const cleaned = fixRepoComments(rootDir, allFiles, issues);
  console.log(`comments:clean removed comments from ${cleaned} file(s)`);
  reportIssues(issues, full);
  return issues.length > 0 ? 1 : 0;
}

function runGate(): number {
  const rootDir = process.cwd();
  const fixComments = process.argv.includes("--fix-comments");
  const strictMode = process.argv.includes("--strict");
  const fullMode = process.argv.includes("--full");
  const allFiles: string[] = [];
  collectFiles(rootDir, rootDir, allFiles);
  const issues: GateIssue[] = [];
  checkBunRuntime(issues);
  if (fixComments) return runFixCommentsMode(rootDir, allFiles, issues, fullMode);
  checkNonTsComments(rootDir, allFiles, issues);
  const meta = collectPackageMetadata(rootDir, allFiles, strictMode, issues);
  checkKnipIgnoreOnlyScaffolds(rootDir, meta.scaffoldDirs, issues);
  const tsFileCount = runProgramChecks(rootDir, allFiles, meta, issues);
  runKnipCheck(rootDir, issues);
  if (issues.length > 0) {
    reportIssues(issues, fullMode);
    return 1;
  }
  console.log(`GATE OK ${tsFileCount}ts ${allFiles.length}f`);
  return 0;
}

process.exit(runGate());
