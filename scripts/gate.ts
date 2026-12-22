import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { checkBoundariesInSourceFile } from "./gate/boundaries.js";
import { checkExtraTsComments, checkNonTsComments, checkSourceFileComments, fixRepoComments } from "./gate/comments.js";
import { checkLayerContracts } from "./gate/layer-contracts.js";
import { checkLayerArchitecture, collectProductSrcFiles } from "./gate/layers.js";
import { checkPureAndPolymorphism, reportMultiFileUnionSwitches } from "./gate/pure-checks.js";
import { checkQualityInSourceFile } from "./gate/quality-checks.js";
import { checkCycles, collectScaffoldsAndCheckPkgJson, getJsonProp, parseJsonObject } from "./gate/scaffolds.js";
import { checkTestsInSourceFile } from "./gate/test-checks.js";
import { checkTypesAndPromises } from "./gate/type-checks.js";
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
  rootDir: string;
  scaffoldDirs: ReadonlySet<string>;
  checker: ts.TypeChecker;
  typeCache: Map<ts.Type, "any" | "unknown" | "clean">;
  edges: Map<string, Set<string>>;
  valueEdges: Map<string, Set<string>>;
  unionSwitches: Map<string, Set<string>>;
}

function checkSourceFile(ctx: GateContext, rel: string, sf: ts.SourceFile, issues: GateIssue[]): void {
  checkSourceFileComments(sf, rel, issues);
  checkLayerContracts(sf, ctx.rootDir, rel, ctx.checker, issues);
  checkTypesAndPromises(sf, rel, ctx.checker, issues);
  checkBoundariesInSourceFile(sf, ctx.rootDir, rel, ctx.checker, ctx.edges, ctx.valueEdges, issues);
  checkQualityInSourceFile(sf, rel, ctx.scaffoldDirs, issues);
  checkPureAndPolymorphism(sf, ctx.rootDir, rel, ctx.checker, ctx.unionSwitches, issues);
  checkTestsInSourceFile(sf, rel, issues);
}

function runProgramChecks(rootDir: string, allFiles: readonly string[], scaffoldDirs: ReadonlySet<string>, issues: GateIssue[]): number {
  const parsed = loadBaseTsConfig(rootDir);
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const ctx: GateContext = {
    rootDir,
    scaffoldDirs,
    checker: program.getTypeChecker(),
    typeCache: new Map<ts.Type, "any" | "unknown" | "clean">(),
    edges: new Map<string, Set<string>>(),
    valueEdges: new Map<string, Set<string>>(),
    unionSwitches: new Map<string, Set<string>>(),
  };
  const checkedRelPaths = new Set<string>();
  for (const sf of program.getSourceFiles()) {
    const rel = relative(rootDir, sf.fileName).replaceAll("\\", "/");
    if (isVendoredSourceFile(sf) || isSkippedRelDir(rel)) continue;
    checkedRelPaths.add(rel);
    checkSourceFile(ctx, rel, sf, issues);
  }
  checkExtraTsComments(rootDir, allFiles, checkedRelPaths, issues);
  checkCycles(ctx.edges, issues);
  checkLayerArchitecture(rootDir, collectProductSrcFiles(rootDir, allFiles), ctx.edges, ctx.valueEdges, issues);
  reportMultiFileUnionSwitches(ctx.unionSwitches, issues);
  return parsed.fileNames.length;
}

function reportIssues(issues: readonly GateIssue[]): void {
  for (const issue of issues) console.error(`${issue.file}:${issue.line}:${issue.col} [${issue.rule}] ${issue.message}`);
}

function runFixCommentsMode(rootDir: string, allFiles: readonly string[], issues: GateIssue[]): number {
  const cleaned = fixRepoComments(rootDir, allFiles, issues);
  console.log(`comments:clean removed comments from ${cleaned} file(s)`);
  reportIssues(issues);
  return issues.length > 0 ? 1 : 0;
}

function runGate(): number {
  const rootDir = process.cwd();
  const fixComments = process.argv.includes("--fix-comments");
  const strictMode = process.argv.includes("--strict");
  const allFiles: string[] = [];
  collectFiles(rootDir, rootDir, allFiles);
  const issues: GateIssue[] = [];
  checkBunRuntime(issues);
  if (fixComments) return runFixCommentsMode(rootDir, allFiles, issues);
  checkNonTsComments(rootDir, allFiles, issues);
  const scaffoldDirs = collectScaffoldsAndCheckPkgJson(rootDir, allFiles, strictMode, issues);
  checkKnipIgnoreOnlyScaffolds(rootDir, scaffoldDirs, issues);
  const tsFileCount = runProgramChecks(rootDir, allFiles, scaffoldDirs, issues);
  if (issues.length > 0) {
    reportIssues(issues);
    console.error(`gate failed with ${issues.length} violation(s)`);
    return 1;
  }
  console.log(`gate ok (${tsFileCount} ts files, ${allFiles.length} repo files checked)`);
  return 0;
}

process.exit(runGate());
