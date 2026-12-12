Selected Files Directory Structure:

└── ./
    ├── .githooks
    │   └── pre-commit
    ├── .github
    │   ├── actions
    │   │   └── setup-bun
    │   │       └── action.yml
    │   ├── workflows
    │   │   └── ci.yml
    │   └── CODEOWNERS
    ├── scripts
    │   ├── gate
    │   │   ├── boundaries.ts
    │   │   ├── comments.ts
    │   │   ├── hash-comments.ts
    │   │   ├── layer-contracts.ts
    │   │   ├── layers.ts
    │   │   ├── pure-checks.ts
    │   │   ├── quality-checks.ts
    │   │   ├── scaffolds.ts
    │   │   ├── test-checks.ts
    │   │   ├── type-checks.ts
    │   │   ├── type-core.ts
    │   │   └── types.ts
    │   ├── build-packages.ts
    │   ├── gate.ts
    │   ├── shared.ts
    │   ├── test-invariants.ts
    │   └── test-preload.ts
    ├── .gitattributes
    ├── .gitignore
    ├── .jscpd.json
    ├── biome.json
    ├── bunfig.toml
    ├── knip.json
    ├── package.json
    └── tsconfig.base.json



--- .gitattributes ---

* text=auto eol=lf
*.sh text eol=lf
.githooks/* text eol=lf


--- .githooks/pre-commit ---

#!/usr/bin/env sh
set -eu
bun run lint
bun run typecheck


--- .github/CODEOWNERS ---

/package.json @maintainers
/tsconfig.base.json @maintainers
/biome.json @maintainers
/bunfig.toml @maintainers
/knip.json @maintainers
/.jscpd.json @maintainers
/scripts/ @maintainers
/.github/ @maintainers
/docs/ @maintainers
/spec/ @maintainers
/core/ @maintainers


--- .github/actions/setup-bun/action.yml ---

name: Setup Bun Canary
runs:
  using: composite
  steps:
    - uses: oven-sh/setup-bun@v2
      with:
        bun-version: canary
    - uses: actions/cache@v4
      with:
        path: ~/.bun/install/cache
        key: ${{ runner.os }}-bun-canary-${{ hashFiles('bun.lock', 'bun.lockb', 'package.json', 'packages/*/package.json', 'examples/*/package.json') }}
        restore-keys: |
          ${{ runner.os }}-bun-canary-
    - shell: bash
      run: bun --revision | grep -q -- '-canary\.'
    - shell: bash
      run: bun install --frozen-lockfile


--- .github/workflows/ci.yml ---

name: CI

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

concurrency:
  group: ci-${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: ${{ github.event_name == 'pull_request' && 0 || 1 }}
      - uses: ./.github/actions/setup-bun
      - run: bun audit --audit-level=high
      - run: bun run lint
      - run: bun run typecheck
      - run: bun -e "for (const p of ['spec/v1/policy.schema.json', 'spec/v1/vectors/core-v1.json']) if (await Bun.file(p).exists()) JSON.parse(await Bun.file(p).text());"
      - if: github.event_name == 'pull_request'
        run: |
          BASE="origin/${{ github.base_ref }}"
          BASE_COV=$(git show "$BASE:bunfig.toml" | sed -n 's/^coverageThreshold = //p')
          CURR_COV=$(sed -n 's/^coverageThreshold = //p' bunfig.toml)
          bun -e "if (Number('$CURR_COV') < Number('$BASE_COV')) process.exit(1)"
          if git diff "$BASE...HEAD" -- 'packages/*/src/**/*.ts' 'examples/*/src/**/*.ts' | grep -E '^\+.*export .*(V2|Legacy|Old|Compat)\b'; then exit 1; fi

  test:
    needs: gate
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: ./.github/actions/setup-bun
      - run: bun run test
      - if: hashFiles('core/Cargo.toml') != ''
        run: cargo test --manifest-path core/Cargo.toml

  build:
    needs: gate
    strategy:
      fail-fast: true
      matrix:
        os: [ubuntu-latest, macos-latest]
    runs-on: ${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
      - uses: ./.github/actions/setup-bun
      - run: bun run build
      - run: bun run compile
      - run: |
          H1=$(bun -e 'import { Glob } from "bun"; const h = new Bun.CryptoHasher("sha256"); for (const p of [...new Glob("packages/*/dist/**/*").scanSync({ cwd: ".", onlyFiles: true })].toSorted().concat(["dist/shop", "dist/stateful-sqlite"])) { h.update(p); h.update(await Bun.file(p).bytes()); } console.log(h.digest("hex"));')
          bun run build
          bun run compile
          H2=$(bun -e 'import { Glob } from "bun"; const h = new Bun.CryptoHasher("sha256"); for (const p of [...new Glob("packages/*/dist/**/*").scanSync({ cwd: ".", onlyFiles: true })].toSorted().concat(["dist/shop", "dist/stateful-sqlite"])) { h.update(p); h.update(await Bun.file(p).bytes()); } console.log(h.digest("hex"));')
          test "$H1" = "$H2"
          test -z "$(git status --porcelain)"
          for bin in shop stateful-sqlite; do
            test -x "dist/$bin"
            SIZE=$(bun -e "console.log(Bun.file('dist/$bin').size)")
            test "$SIZE" -lt 167772160
            OUT=$(./dist/"$bin" --__dyffr_invalid_flag__ 2>/tmp/"$bin".err || echo "EXIT:$?")
            echo "$OUT" | grep -q "^EXIT:[1-9]"
            test -z "$(echo "$OUT" | sed '/^EXIT:/d')"
            bun -e "const e = JSON.parse(await Bun.file('/tmp/$bin.err').text()); if (!e.code || !e.trace_id) process.exit(1);"
          done


--- .gitignore ---

node_modules/
dist/
coverage/
core/target/
.env
.env.*
*.tsbuildinfo
*.tmp.*
.DS_Store


--- .jscpd.json ---

{
  "threshold": 0,
  "minTokens": 50,
  "minLines": 5,
  "reporters": ["console"],
  "format": ["typescript", "javascript"],
  "path": ["."],
  "ignore": [
    "**/node_modules/**",
    "**/dist/**",
    "**/coverage/**",
    "**/.git/**",
    "**/docs/**",
    "**/core/target/**",
    "**/*.test.ts",
    "**/*.spec.ts"
  ]
}


--- biome.json ---

{
  "$schema": "https://biomejs.dev/schemas/1.9.0/schema.json",
  "vcs": {
    "enabled": true,
    "clientKind": "git",
    "useIgnoreFile": true
  },
  "files": {
    "ignoreUnknown": false,
    "ignore": ["node_modules", "dist", "coverage", ".git", "core/target"]
  },
  "organizeImports": {
    "enabled": true
  },
  "formatter": {
    "enabled": true,
    "indentStyle": "space",
    "indentWidth": 2,
    "lineWidth": 140
  },
  "linter": {
    "enabled": true,
    "rules": {
      "recommended": true,
      "complexity": {
        "useLiteralKeys": "off"
      },
      "correctness": {
        "noUnusedImports": "error",
        "noUnusedVariables": "error",
        "noUnusedFunctionParameters": "error",
        "noUnusedPrivateClassMembers": "error"
      },
      "performance": {
        "noAccumulatingSpread": "error",
        "noDelete": "error",
        "noReExportAll": "error"
      },
      "style": {
        "useImportType": "error",
        "useExportType": "error",
        "useConst": "error",
        "noVar": "error",
        "noParameterAssign": "error",
        "useCollapsedElseIf": "error",
        "useNodejsImportProtocol": "error",
        "noNonNullAssertion": "error"
      },
      "suspicious": {
        "noExplicitAny": "error",
        "noImplicitAnyLet": "error",
        "noDoubleEquals": "error",
        "noAssignInExpressions": "error",
        "noConsoleLog": "error",
        "noGlobalAssign": "error",
        "noShadowRestrictedNames": "error",
        "noConfusingVoidType": "error"
      }
    }
  },
  "overrides": [
    {
      "include": ["scripts/**/*.ts", "packages/cli/src/channel.core.ts", "packages/mcp/src/stdio.core.ts", "packages/mcp/src/http.core.ts"],
      "linter": {
        "rules": {
          "suspicious": {
            "noConsoleLog": "off"
          }
        }
      }
    }
  ]
}


--- bunfig.toml ---

[test]
coverage = true
coverageThreshold = 0.90
coveragePathIgnorePatterns = ["scripts/**"]
timeout = 10000
preload = ["./scripts/test-preload.ts"]


--- knip.json ---

{
  "$schema": "https://unpkg.com/knip@5/schema.json",
  "entry": [
    "packages/*/src/index.ts",
    "examples/*/src/index.ts",
    "scripts/build-packages.ts",
    "scripts/gate.ts",
    "scripts/test-preload.ts",
    "scripts/test-invariants.ts"
  ],
  "project": ["packages/**/*.ts", "examples/**/*.ts", "scripts/**/*.ts"],
  "ignore": [],
  "ignoreDependencies": []
}


--- package.json ---

{
  "name": "dyffr-monorepo",
  "private": true,
  "engines": {
    "bun": ">=1.4.0-canary"
  },
  "workspaces": ["packages/*", "examples/*"],
  "scripts": {
    "test": "bun test --concurrent --pass-with-no-tests",
    "typecheck": "tsc --noEmit -p tsconfig.base.json",
    "lint:biome": "biome check .",
    "lint:gate": "bun run scripts/gate.ts",
    "lint:dead": "knip --no-progress",
    "lint:dry": "jscpd --config .jscpd.json",
    "lint": "bun run lint:biome && bun run lint:gate && bun run lint:dead && bun run lint:dry",
    "comments:clean": "bun run scripts/gate.ts --fix-comments && biome check --write .",
    "build": "bun run scripts/build-packages.ts",
    "compile:shop": "bun build examples/shop/src/index.ts --compile --outfile dist/shop",
    "compile:sqlite": "bun build examples/stateful-sqlite/src/index.ts --compile --outfile dist/stateful-sqlite",
    "compile": "bun run compile:shop && bun run compile:sqlite",
    "ci": "bun run lint && bun run typecheck && bun run test && bun run build && bun run compile",
    "prepare": "git config core.hooksPath .githooks || true"
  },
  "devDependencies": {
    "@biomejs/biome": "^1.9.0",
    "@types/bun": "latest",
    "jscpd": "^4.0.5",
    "knip": "^5.46.0",
    "typescript": "^5.7.0"
  }
}


--- scripts/build-packages.ts ---

import { existsSync, readdirSync, rmSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import ts from "typescript";
import { loadBaseTsConfig } from "./shared";

const BUILD_ORDER: readonly string[] = [
  "codec",
  "viewsig",
  "merkle",
  "store",
  "store-redis",
  "store-s3",
  "wal",
  "gate",
  "cli",
  "mcp",
  "sdk",
];

function collectTsSources(dir: string, out: string[]): void {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsSources(fullPath, out);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    if (extname(entry.name) === ".ts" && !entry.name.endsWith(".d.ts")) {
      out.push(fullPath);
    }
  }
}

function discoverPackageDirs(packagesRoot: string): string[] {
  if (!existsSync(packagesRoot)) {
    return [];
  }
  const entries = readdirSync(packagesRoot, { withFileTypes: true });
  const existing = new Set<string>();
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const pkgDir = join(packagesRoot, entry.name);
    if (existsSync(join(pkgDir, "package.json")) && existsSync(join(pkgDir, "src/index.ts"))) {
      existing.add(entry.name);
    }
  }

  const ordered: string[] = [];
  for (const name of BUILD_ORDER) {
    if (existing.has(name)) {
      ordered.push(join(packagesRoot, name));
      existing.delete(name);
    }
  }
  for (const remaining of [...existing].sort()) {
    ordered.push(join(packagesRoot, remaining));
  }
  return ordered;
}

async function buildPackage(rootDir: string, pkgDir: string, baseOptions: ts.CompilerOptions): Promise<boolean> {
  const srcDir = join(pkgDir, "src");
  const distDir = join(pkgDir, "dist");
  const entrypoint = join(srcDir, "index.ts");

  rmSync(distDir, { recursive: true, force: true });

  const bundle = await Bun.build({
    entrypoints: [entrypoint],
    outdir: distDir,
    root: srcDir,
    target: "bun",
    format: "esm",
    splitting: false,
    sourcemap: "external",
    packages: "external",
  });

  if (!bundle.success) {
    for (const log of bundle.logs) {
      console.error(log.message);
    }
    return false;
  }

  const srcFiles: string[] = [];
  collectTsSources(srcDir, srcFiles);

  const dtsOptions: ts.CompilerOptions = {
    ...baseOptions,
    customConditions: [],
    noEmit: false,
    declaration: true,
    declarationMap: true,
    emitDeclarationOnly: true,
    outDir: distDir,
    rootDir: srcDir,
  };

  const program = ts.createProgram(srcFiles, dtsOptions);
  const emitResult = program.emit();
  const diagnostics = ts.getPreEmitDiagnostics(program).concat(emitResult.diagnostics);

  if (diagnostics.length > 0 || emitResult.emitSkipped) {
    const host: ts.FormatDiagnosticsHost = {
      getCanonicalFileName: (path: string): string => path,
      getCurrentDirectory: (): string => rootDir,
      getNewLine: (): string => "\n",
    };
    console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, host));
    return false;
  }

  return true;
}

async function main(): Promise<number> {
  const rootDir = process.cwd();
  const packagesRoot = resolve(rootDir, "packages");
  const pkgDirs = discoverPackageDirs(packagesRoot);

  if (pkgDirs.length === 0) {
    console.error("build-packages: no workspace packages found under packages/");
    return 1;
  }

  const baseParsed = loadBaseTsConfig(rootDir);

  for (const pkgDir of pkgDirs) {
    const ok = await buildPackage(rootDir, pkgDir, baseParsed.options);
    if (!ok) {
      console.error(`build-packages: failed on ${pkgDir}`);
      return 1;
    }
  }

  console.log(`build-packages: built ${pkgDirs.length} package(s)`);
  return 0;
}

process.exit(await main());


--- scripts/gate.ts ---

import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { checkBoundariesInSourceFile } from "./gate/boundaries";
import { checkExtraTsComments, checkNonTsComments, checkSourceFileComments, fixRepoComments } from "./gate/comments";
import { checkLayerContracts } from "./gate/layer-contracts";
import { checkLayerArchitecture, collectProductSrcFiles } from "./gate/layers";
import { checkPureAndPolymorphism, reportMultiFileUnionSwitches } from "./gate/pure-checks";
import { checkQualityInSourceFile } from "./gate/quality-checks";
import { checkCycles, collectScaffoldsAndCheckPkgJson, getJsonProp, parseJsonObject } from "./gate/scaffolds";
import { checkTestsInSourceFile } from "./gate/test-checks";
import { checkTypesAndPromises } from "./gate/type-checks";
import type { GateIssue } from "./gate/types";
import { loadBaseTsConfig } from "./shared";

const SKIP_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", "dist", "coverage", ".turbo"]);

function collectFiles(rootDir: string, currentDir: string, out: string[]): void {
  const entries = readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      const rel = relative(rootDir, fullPath).replaceAll("\\", "/");
      if (rel === "docs" || rel.startsWith("docs/") || rel === "core/target" || rel.startsWith("core/target/")) continue;
      collectFiles(rootDir, fullPath, out);
      continue;
    }
    if (entry.isFile()) out.push(fullPath);
  }
}

function checkBunRuntime(issues: GateIssue[]): void {
  const bunVer = process.versions.bun;
  if (bunVer === undefined) {
    issues.push({ file: "package.json", line: 1, col: 1, rule: "bun-canary-required", message: "must run under Bun canary, not Node" });
    return;
  }
  const [majStr, minStr] = bunVer.split(".");
  const major = Number(majStr ?? "0");
  const minor = Number(minStr ?? "0");
  if (major < 1 || (major === 1 && minor < 4)) {
    issues.push({ file: "package.json", line: 1, col: 1, rule: "bun-canary-required", message: `Bun ${bunVer} requires >=1.4.0-canary` });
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
        message: `knip ignore '${el.text}' lacks dyffrScaffold: true`,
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
  checkTypesAndPromises(sf, rel, ctx.checker, ctx.typeCache, issues);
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
    if (isVendoredSourceFile(sf)) continue;
    const rel = relative(rootDir, sf.fileName).replaceAll("\\", "/");
    checkedRelPaths.add(rel);
    checkSourceFile(ctx, rel, sf, issues);
  }
  checkExtraTsComments(rootDir, allFiles, checkedRelPaths, issues);
  checkCycles(ctx.edges, issues);
  checkLayerArchitecture(collectProductSrcFiles(rootDir, allFiles), ctx.edges, ctx.valueEdges, issues);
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


--- scripts/gate/boundaries.ts ---

import { existsSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import { isPropertyOrDeclName } from "./type-core";
import {
  ALLOWED_WORKSPACE_DEPS,
  FORBIDDEN_NODE_BARE,
  FORBIDDEN_PURE_GLOBALS,
  type GateIssue,
  NATIVE_REPLACED_NODE_IMPORTS,
  PURE_PACKAGE_DIRS,
  type PackageContext,
  addNodeIssue,
  isProductSrc,
} from "./types";

interface BoundaryCtx {
  sf: ts.SourceFile;
  rootDir: string;
  relPath: string;
  pkg: PackageContext | null;
  inSrc: boolean;
  edges: Map<string, Set<string>>;
  valueEdges: Map<string, Set<string>>;
  issues: GateIssue[];
}

export function resolvePackageContext(rootDir: string, filePath: string): PackageContext | null {
  const rel = relative(rootDir, filePath).replaceAll("\\", "/");
  const [group, pkgDir] = rel.split("/");
  if (group === "packages" && pkgDir !== undefined) {
    return {
      key: `@dyffr/${pkgDir}`,
      dirPrefix: `packages/${pkgDir}`,
      root: resolve(rootDir, "packages", pkgDir),
      isPure: PURE_PACKAGE_DIRS.has(pkgDir),
    };
  }
  if (group === "examples" && pkgDir !== undefined) {
    return { key: `examples/${pkgDir}`, dirPrefix: `examples/${pkgDir}`, root: resolve(rootDir, "examples", pkgDir), isPure: false };
  }
  return null;
}

function isTypeOnlyPosition(node: ts.Node): boolean {
  let curr: ts.Node | undefined = node.parent;
  while (curr !== undefined) {
    if (ts.isTypeNode(curr)) return true;
    curr = curr.parent;
  }
  return false;
}

export function resolveLocalTarget(rootDir: string, fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}.d.ts`, `${base}.js`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (existsSync(candidate)) return relative(rootDir, candidate).replaceAll("\\", "/");
  }
  return null;
}

function addEdge(graph: Map<string, Set<string>>, from: string, to: string): void {
  const set = graph.get(from) ?? new Set<string>();
  set.add(to);
  graph.set(from, set);
}

function isTypeOnlyDecl(
  clauseOrDecl: ts.ImportClause | ts.ExportDeclaration | undefined,
  named: ts.NamedImports | ts.NamedExports | undefined,
): boolean {
  if (clauseOrDecl === undefined) return false;
  if (clauseOrDecl.isTypeOnly) return true;
  return named?.elements.every((el) => el.isTypeOnly) ?? false;
}

function validateLocalImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string, typeOnly: boolean): void {
  const target = resolveLocalTarget(ctx.rootDir, ctx.sf.fileName, specifier);
  if (target !== null) {
    addEdge(ctx.edges, ctx.relPath, target);
    if (!typeOnly) addEdge(ctx.valueEdges, ctx.relPath, target);
    if (ctx.inSrc && (!isProductSrc(target) || target.endsWith(".d.ts"))) {
      addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `forbidden import target '${target}'`, ctx.issues);
    }
  }
  if (
    ctx.pkg !== null &&
    relative(ctx.pkg.root, resolve(dirname(ctx.sf.fileName), specifier))
      .replaceAll("\\", "/")
      .startsWith("..")
  ) {
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `cross-package relative import '${specifier}' forbidden`, ctx.issues);
  }
}

function validateWorkspaceImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
  if (specifier.split("/").length > 2)
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `subpath import '${specifier}' forbidden`, ctx.issues);
  if (ctx.pkg === null) return;
  if (specifier === ctx.pkg.key) {
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `self-import '${specifier}' forbidden`, ctx.issues);
    return;
  }
  const allowed = ALLOWED_WORKSPACE_DEPS[ctx.pkg.key];
  if (allowed !== undefined && !allowed.includes(specifier)) {
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `${ctx.pkg.key} must not depend on ${specifier}`, ctx.issues);
  }
}

function validatePackageImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
  if (ctx.pkg?.isPure && ctx.inSrc) {
    const isNodeOrBun = specifier.startsWith("node:") || specifier === "bun" || specifier.startsWith("bun:");
    if (isNodeOrBun || FORBIDDEN_NODE_BARE.has(specifier)) {
      addNodeIssue(ctx.sf, ctx.relPath, specNode, "pure-core-zero-io", `forbidden import '${specifier}' in ${ctx.pkg.key}`, ctx.issues);
      return;
    }
  }
  if (ctx.inSrc && NATIVE_REPLACED_NODE_IMPORTS.has(specifier)) {
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "native-first", `use native Bun/Web API instead of '${specifier}'`, ctx.issues);
  }
}

function validateSpecifier(ctx: BoundaryCtx, specNode: ts.Node, specifier: string, typeOnly: boolean): void {
  if (specifier.startsWith(".")) validateLocalImport(ctx, specNode, specifier, typeOnly);
  else if (specifier.startsWith("@dyffr/")) validateWorkspaceImport(ctx, specNode, specifier);
  else validatePackageImport(ctx, specNode, specifier);
}

function checkGlobalIdentifier(ctx: BoundaryCtx, node: ts.Identifier, checker: ts.TypeChecker): void {
  if (!ctx.inSrc || isTypeOnlyPosition(node) || isPropertyOrDeclName(node)) return;
  const pkg = ctx.pkg;
  const isPureGlobal = pkg?.isPure && FORBIDDEN_PURE_GLOBALS.has(node.text);
  if (!isPureGlobal && node.text !== "Buffer") return;
  const decls = checker.getSymbolAtLocation(node)?.getDeclarations();
  const isLocal = pkg !== null && (decls?.some((d) => !relative(pkg.root, d.getSourceFile().fileName).startsWith("..")) ?? false);
  if (!isLocal) {
    const rule = isPureGlobal ? "pure-core-zero-io" : "native-first";
    addNodeIssue(ctx.sf, ctx.relPath, node, rule, `forbidden global '${node.text}'`, ctx.issues);
  }
}

function checkDynamicLoad(ctx: BoundaryCtx, node: ts.CallExpression): void {
  const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isReq = ts.isIdentifier(node.expression) && node.expression.text === "require";
  if (!isDynImport && !isReq) return;
  const arg = node.arguments[0];
  if (arg !== undefined && ts.isStringLiteral(arg)) validateSpecifier(ctx, arg, arg.text, false);
  else if (ctx.pkg?.isPure && ctx.inSrc) {
    addNodeIssue(ctx.sf, ctx.relPath, node, "pure-core-zero-io", "dynamic import/require forbidden", ctx.issues);
  }
}

function checkMathRandomInPure(ctx: BoundaryCtx, node: ts.Node): boolean {
  if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression)) return false;
  if (node.expression.text !== "Math" || node.name.text !== "random") return false;
  if (ctx.pkg?.isPure && ctx.inSrc) {
    addNodeIssue(ctx.sf, ctx.relPath, node, "pure-core-zero-io", "Math.random forbidden in pure core", ctx.issues);
  }
  return true;
}

function checkImportDeclaration(ctx: BoundaryCtx, node: ts.ImportDeclaration): void {
  if (!ts.isStringLiteral(node.moduleSpecifier)) return;
  const named = node.importClause?.namedBindings;
  const typeOnly = isTypeOnlyDecl(node.importClause, named !== undefined && ts.isNamedImports(named) ? named : undefined);
  validateSpecifier(ctx, node.moduleSpecifier, node.moduleSpecifier.text, typeOnly);
}

function checkExportDeclaration(ctx: BoundaryCtx, node: ts.ExportDeclaration): void {
  if (node.moduleSpecifier === undefined || !ts.isStringLiteral(node.moduleSpecifier)) return;
  const clause = node.exportClause;
  const typeOnly = isTypeOnlyDecl(node, clause !== undefined && ts.isNamedExports(clause) ? clause : undefined);
  validateSpecifier(ctx, node.moduleSpecifier, node.moduleSpecifier.text, typeOnly);
}

export function checkBoundariesInSourceFile(
  sf: ts.SourceFile,
  rootDir: string,
  relPath: string,
  checker: ts.TypeChecker,
  edges: Map<string, Set<string>>,
  valueEdges: Map<string, Set<string>>,
  issues: GateIssue[],
): void {
  const pkg = resolvePackageContext(rootDir, sf.fileName);
  const relPkg = pkg !== null ? relative(pkg.root, sf.fileName).replaceAll("\\", "/") : "";
  const inSrc = pkg !== null && (relPkg === "src" || relPkg.startsWith("src/"));
  const ctx: BoundaryCtx = { sf, rootDir, relPath, pkg, inSrc, edges, valueEdges, issues };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) checkImportDeclaration(ctx, node);
    else if (ts.isExportDeclaration(node)) checkExportDeclaration(ctx, node);
    else if (ts.isCallExpression(node)) checkDynamicLoad(ctx, node);
    else if (ctx.inSrc && ts.isImportTypeNode(node))
      addNodeIssue(ctx.sf, ctx.relPath, node, "no-reexport", "inline import() type forbidden", ctx.issues);
    else if (!checkMathRandomInPure(ctx, node) && ts.isIdentifier(node)) checkGlobalIdentifier(ctx, node, checker);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}


--- scripts/gate/comments.ts ---

import { readFileSync, writeFileSync } from "node:fs";
import { extname, relative } from "node:path";
import ts from "typescript";
import { filterNonShebang, findHashComments, stripHashComments } from "./hash-comments";
import { CODE_EXTS, type GateIssue, lineColAt } from "./types";

interface CommentSpan {
  pos: number;
  end: number;
}

const HASH_EXTS: ReadonlySet<string> = new Set([".yml", ".yaml", ".toml"]);

function collectLeafTokens(node: ts.Node, sf: ts.SourceFile, out: ts.Node[]): void {
  if (ts.isJSDoc(node)) return;
  const children = node.getChildren(sf);
  if (children.length === 0) {
    if (node.kind !== ts.SyntaxKind.SyntaxList) out.push(node);
    return;
  }
  for (const child of children) collectLeafTokens(child, sf, out);
}

function findTsCommentsInSourceFile(sf: ts.SourceFile): CommentSpan[] {
  const tokens: ts.Node[] = [];
  collectLeafTokens(sf, sf, tokens);
  const byPos = new Map<number, CommentSpan>();
  const addRanges = (ranges: readonly ts.CommentRange[] | undefined): void => {
    if (ranges === undefined) return;
    for (const range of ranges) if (!byPos.has(range.pos)) byPos.set(range.pos, { pos: range.pos, end: range.end });
  };
  for (const token of tokens) {
    addRanges(ts.getLeadingCommentRanges(sf.text, token.pos));
    addRanges(ts.getTrailingCommentRanges(sf.text, token.end));
  }
  return [...byPos.values()].toSorted((a, b) => a.pos - b.pos);
}

function needsSpaceBetween(prevChar: string | undefined, nextChar: string | undefined): boolean {
  const isIdent = (ch: string | undefined): boolean => ch !== undefined && /^[A-Za-z0-9_$]$/.test(ch);
  if (isIdent(prevChar) && isIdent(nextChar)) return true;
  if ((prevChar === "+" && nextChar === "+") || (prevChar === "-" && nextChar === "-")) return true;
  return (prevChar === "/" && (nextChar === "/" || nextChar === "*")) || (prevChar === "*" && nextChar === "/");
}

function cleanupTouchedLines(joined: string, touchedLines: ReadonlySet<number>): string {
  const lines = joined.split("\n");
  const out: string[] = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line === undefined) continue;
    if (!touchedLines.has(idx)) {
      out.push(line);
      continue;
    }
    const hasCr = line.endsWith("\r");
    const trimmed = (hasCr ? line.slice(0, -1) : line).replace(/[ \t]+$/, "");
    if (trimmed !== "") out.push(hasCr ? `${trimmed}\r` : trimmed);
  }
  return out.join("\n");
}

function stripTsComments(content: string, spans: readonly CommentSpan[]): string {
  if (spans.length === 0) return content;
  const chunks: string[] = [];
  const touchedLines = new Set<number>();
  let cursor = 0;
  let currentLine = 0;
  for (const span of spans) {
    if (span.pos < cursor) continue;
    const kept = content.slice(cursor, span.pos);
    chunks.push(kept);
    for (let i = 0; i < kept.length; i++) if (kept.charCodeAt(i) === 10) currentLine++;
    touchedLines.add(currentLine);
    if (!content.slice(span.pos, span.end).includes("\n") && needsSpaceBetween(content[span.pos - 1], content[span.end])) chunks.push(" ");
    cursor = span.end;
  }
  chunks.push(content.slice(cursor));
  return cleanupTouchedLines(chunks.join(""), touchedLines);
}

function checkHashHits(rel: string, content: string, shell: boolean, issues: GateIssue[]): void {
  const raw = findHashComments(content);
  const hits = shell ? filterNonShebang(raw, content) : raw;
  for (const hit of hits) issues.push({ file: rel, line: hit.line, col: hit.col, rule: "no-comments", message: "comments forbidden" });
}

export function checkNonTsComments(rootDir: string, files: readonly string[], issues: GateIssue[]): void {
  for (const filePath of files) {
    const rel = relative(rootDir, filePath).replaceAll("\\", "/");
    const ext = extname(filePath);
    const shell = ext === ".sh" || rel.startsWith(".githooks/");
    if (CODE_EXTS.has(ext) || (ext !== ".json" && !HASH_EXTS.has(ext) && !shell)) continue;
    const content = readFileSync(filePath, "utf8");
    if (ext === ".json") {
      try {
        JSON.parse(content);
      } catch {
        issues.push({ file: rel, line: 1, col: 1, rule: "no-comments", message: "invalid JSON or comment in .json file" });
      }
      continue;
    }
    checkHashHits(rel, content, shell, issues);
  }
}

export function checkSourceFileComments(sf: ts.SourceFile, rel: string, issues: GateIssue[]): void {
  for (const span of findTsCommentsInSourceFile(sf)) {
    const pos = lineColAt(sf.text, span.pos);
    issues.push({ file: rel, line: pos.line, col: pos.col, rule: "no-comments", message: "comments forbidden" });
  }
  const visit = (node: ts.Node): void => {
    if (ts.isExpressionStatement(node) && (ts.isStringLiteral(node.expression) || ts.isNoSubstitutionTemplateLiteral(node.expression))) {
      const pos = lineColAt(sf.text, node.getStart(sf));
      issues.push({ file: rel, line: pos.line, col: pos.col, rule: "no-comments", message: "standalone string statement forbidden" });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

export function checkExtraTsComments(rootDir: string, files: readonly string[], checked: ReadonlySet<string>, issues: GateIssue[]): void {
  for (const filePath of files) {
    if (!CODE_EXTS.has(extname(filePath))) continue;
    const rel = relative(rootDir, filePath).replaceAll("\\", "/");
    if (!checked.has(rel))
      checkSourceFileComments(ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.ESNext, true), rel, issues);
  }
}

export function fixRepoComments(rootDir: string, files: readonly string[], issues: GateIssue[]): number {
  let cleaned = 0;
  for (const filePath of files) {
    const rel = relative(rootDir, filePath).replaceAll("\\", "/");
    const ext = extname(filePath);
    const content = readFileSync(filePath, "utf8");
    if (CODE_EXTS.has(ext)) {
      const spans = findTsCommentsInSourceFile(ts.createSourceFile(filePath, content, ts.ScriptTarget.ESNext, true));
      if (spans.length === 0) continue;
      const stripped = stripTsComments(content, spans);
      if (stripped !== content) {
        writeFileSync(filePath, stripped, "utf8");
        cleaned++;
      }
      checkSourceFileComments(ts.createSourceFile(filePath, stripped, ts.ScriptTarget.ESNext, true), rel, issues);
      continue;
    }
    const shell = ext === ".sh" || rel.startsWith(".githooks/");
    if (!HASH_EXTS.has(ext) && !shell) continue;
    const hits = shell ? filterNonShebang(findHashComments(content), content) : findHashComments(content);
    if (hits.length === 0) continue;
    const stripped = stripHashComments(content, shell);
    if (stripped !== content) {
      writeFileSync(filePath, stripped, "utf8");
      cleaned++;
    }
    checkHashHits(rel, stripped, shell, issues);
  }
  return cleaned;
}


--- scripts/gate/hash-comments.ts ---

interface HashCommentHit {
  line: number;
  col: number;
  commentStart: number;
}

interface LineSpan {
  triple: "" | "'''" | '"""';
  quote: "" | "'" | '"';
  escaped: boolean;
}

function matchTriple(line: string, i: number): "" | "'''" | '"""' {
  if (line.startsWith('"""', i)) return '"""';
  if (line.startsWith("'''", i)) return "'''";
  return "";
}

function advanceQuotedChar(line: string, i: number, span: LineSpan): number {
  const ch = line[i] ?? "";
  if (span.triple !== "") {
    if (line.startsWith(span.triple, i) && !(span.triple === '"""' && span.escaped)) {
      span.triple = "";
      span.escaped = false;
      return 2;
    }
    span.escaped = ch === "\\" && !span.escaped;
    return 0;
  }
  if (ch === span.quote && !(span.quote === '"' && span.escaped)) span.quote = "";
  span.escaped = span.quote === '"' && ch === "\\" && !span.escaped;
  return 0;
}

function findHashCommentInLine(line: string, state: { triple: "" | "'''" | '"""' }): number | null {
  const span: LineSpan = { triple: state.triple, quote: "", escaped: false };
  for (let i = 0; i < line.length; i++) {
    if (span.triple !== "" || span.quote !== "") {
      i += advanceQuotedChar(line, i, span);
      continue;
    }
    const triple = matchTriple(line, i);
    if (triple !== "") {
      span.triple = triple;
      i += 2;
      continue;
    }
    const ch = line[i] ?? "";
    if (ch === '"' || ch === "'") span.quote = ch;
    else if (ch === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
      state.triple = span.triple;
      return i;
    }
  }
  state.triple = span.triple;
  return null;
}

export function findHashComments(content: string): HashCommentHit[] {
  const lines = content.split("\n");
  const hits: HashCommentHit[] = [];
  const state: { triple: "" | "'''" | '"""' } = { triple: "" };
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line === undefined) continue;
    const colIdx = findHashCommentInLine(line.endsWith("\r") ? line.slice(0, -1) : line, state);
    if (colIdx !== null) hits.push({ line: idx + 1, col: colIdx + 1, commentStart: colIdx });
  }
  return hits;
}

export function stripHashComments(content: string, preserveShebang: boolean): string {
  const lines = content.split("\n");
  const state: { triple: "" | "'''" | '"""' } = { triple: "" };
  const out: string[] = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line === undefined) continue;
    if (preserveShebang && idx === 0 && line.startsWith("#!")) {
      out.push(line);
      continue;
    }
    const hasCr = line.endsWith("\r");
    const body = hasCr ? line.slice(0, -1) : line;
    const colIdx = findHashCommentInLine(body, state);
    if (colIdx === null) {
      out.push(line);
      continue;
    }
    const before = body.slice(0, colIdx).replace(/[ \t]+$/, "");
    if (before !== "") out.push(hasCr ? `${before}\r` : before);
  }
  return out.join("\n");
}

export function filterNonShebang(hits: readonly HashCommentHit[], content: string): HashCommentHit[] {
  const hasShebang = (content.split("\n")[0] ?? "").startsWith("#!");
  return hits.filter((hit) => !(hasShebang && hit.line === 1 && hit.commentStart === 0));
}


--- scripts/gate/layer-contracts.ts ---

import ts from "typescript";
import { resolveLocalTarget } from "./boundaries";
import { classifySrcRole } from "./layers";
import { type GateIssue, addNodeIssue, isProductSrc } from "./types";

function isImportDecl(decl: ts.Declaration): boolean {
  return ts.isImportSpecifier(decl) || ts.isImportClause(decl) || ts.isNamespaceImport(decl) || ts.isImportEqualsDeclaration(decl);
}

function followLocalAlias(decl: ts.Declaration): ts.Node | null {
  if (ts.isVariableDeclaration(decl) && decl.initializer !== undefined) {
    const init = ts.isParenthesizedExpression(decl.initializer) ? decl.initializer.expression : decl.initializer;
    if (ts.isIdentifier(init)) return init;
  }
  if (ts.isTypeAliasDeclaration(decl)) {
    const inner = ts.isParenthesizedTypeNode(decl.type) ? decl.type.type : decl.type;
    if (ts.isTypeReferenceNode(inner) && inner.typeArguments === undefined) return inner.typeName;
  }
  return null;
}

function resolvesToImport(node: ts.Node, checker: ts.TypeChecker, seen = new Set<ts.Symbol>()): boolean {
  const sym = checker.getSymbolAtLocation(node);
  if (sym === undefined || seen.has(sym)) return false;
  seen.add(sym);
  const decl = sym.getDeclarations()?.[0];
  if (decl === undefined) return false;
  if (isImportDecl(decl)) return true;
  const next = followLocalAlias(decl);
  return next !== null && resolvesToImport(next, checker, seen);
}

function checkAliasSpecifiers(
  sf: ts.SourceFile,
  relPath: string,
  elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>,
  rule: "no-import-alias" | "no-export-alias",
  issues: GateIssue[],
): void {
  for (const el of elements) {
    if (el.propertyName !== undefined) {
      addNodeIssue(sf, relPath, el, rule, `aliasing '${el.propertyName.text} as ${el.name.text}' forbidden`, issues);
    }
  }
}

function checkImportAliases(sf: ts.SourceFile, relPath: string, stmt: ts.ImportDeclaration, issues: GateIssue[]): void {
  const bindings = stmt.importClause?.namedBindings;
  if (bindings === undefined) return;
  if (ts.isNamespaceImport(bindings)) {
    addNodeIssue(sf, relPath, bindings, "no-import-alias", "namespace import alias forbidden", issues);
    return;
  }
  checkAliasSpecifiers(sf, relPath, bindings.elements, "no-import-alias", issues);
}

function checkIndexExport(sf: ts.SourceFile, rootDir: string, relPath: string, stmt: ts.ExportDeclaration, issues: GateIssue[]): void {
  if (stmt.exportClause === undefined || !ts.isNamedExports(stmt.exportClause)) {
    addNodeIssue(sf, relPath, stmt, "no-reexport", "wildcard/namespace export forbidden in index.ts", issues);
  } else {
    checkAliasSpecifiers(sf, relPath, stmt.exportClause.elements, "no-export-alias", issues);
  }
  if (stmt.moduleSpecifier === undefined || !ts.isStringLiteral(stmt.moduleSpecifier)) {
    addNodeIssue(sf, relPath, stmt, "no-reexport", "index.ts exports must target local *.types.ts or *.wire.ts", issues);
    return;
  }
  const spec = stmt.moduleSpecifier.text;
  const target = spec.startsWith(".") ? resolveLocalTarget(rootDir, sf.fileName, spec) : null;
  const targetRole = target !== null ? classifySrcRole(target) : null;
  if (targetRole !== "types" && targetRole !== "wire") {
    addNodeIssue(sf, relPath, stmt.moduleSpecifier, "no-reexport", `index.ts cannot re-export '${spec}'`, issues);
  }
}

function checkNonIndexExport(
  sf: ts.SourceFile,
  relPath: string,
  stmt: ts.ExportDeclaration,
  checker: ts.TypeChecker,
  issues: GateIssue[],
): void {
  if (stmt.moduleSpecifier !== undefined) {
    addNodeIssue(sf, relPath, stmt, "no-reexport", "re-export from another file forbidden; export via src/index.ts", issues);
    return;
  }
  if (stmt.exportClause === undefined || !ts.isNamedExports(stmt.exportClause)) {
    addNodeIssue(sf, relPath, stmt, "no-reexport", "wildcard/namespace export forbidden", issues);
    return;
  }
  checkAliasSpecifiers(sf, relPath, stmt.exportClause.elements, "no-export-alias", issues);
  for (const el of stmt.exportClause.elements) {
    if (resolvesToImport(el.propertyName ?? el.name, checker)) {
      addNodeIssue(sf, relPath, el, "no-reexport", `indirect re-export of '${el.name.text}' forbidden`, issues);
    }
  }
}

function isEmptyImportedInterface(stmt: ts.InterfaceDeclaration, checker: ts.TypeChecker): boolean {
  if (stmt.members.length !== 0 || stmt.heritageClauses?.length !== 1) return false;
  const base = stmt.heritageClauses[0]?.types[0];
  return (
    base !== undefined &&
    stmt.heritageClauses[0]?.types.length === 1 &&
    base.typeArguments === undefined &&
    resolvesToImport(base.expression, checker)
  );
}

function checkTypePassThrough(sf: ts.SourceFile, relPath: string, stmt: ts.Statement, checker: ts.TypeChecker, issues: GateIssue[]): void {
  if (ts.isTypeAliasDeclaration(stmt)) {
    const inner = ts.isParenthesizedTypeNode(stmt.type) ? stmt.type.type : stmt.type;
    if (ts.isTypeReferenceNode(inner) && inner.typeArguments === undefined && resolvesToImport(inner.typeName, checker)) {
      addNodeIssue(sf, relPath, stmt, "no-type-alias-reexport", `pass-through type alias '${stmt.name.text}' forbidden`, issues);
    }
    return;
  }
  if (ts.isInterfaceDeclaration(stmt) && isEmptyImportedInterface(stmt, checker)) {
    addNodeIssue(sf, relPath, stmt, "no-type-alias-reexport", `empty pass-through interface '${stmt.name.text}' forbidden`, issues);
  }
}

function checkVarValueAlias(
  sf: ts.SourceFile,
  relPath: string,
  stmt: ts.VariableStatement,
  checker: ts.TypeChecker,
  issues: GateIssue[],
): void {
  for (const decl of stmt.declarationList.declarations) {
    if (decl.initializer !== undefined && ts.isIdentifier(decl.initializer) && resolvesToImport(decl.initializer, checker)) {
      addNodeIssue(sf, relPath, decl, "no-value-alias", `aliasing import '${decl.initializer.text}' forbidden`, issues);
    }
  }
}

function checkIndexStatement(sf: ts.SourceFile, rootDir: string, relPath: string, stmt: ts.Statement, issues: GateIssue[]): void {
  if (ts.isExportDeclaration(stmt)) {
    checkIndexExport(sf, rootDir, relPath, stmt, issues);
    return;
  }
  const isExample = relPath.startsWith("examples/");
  if (isExample && ts.isImportDeclaration(stmt)) {
    checkImportAliases(sf, relPath, stmt, issues);
    return;
  }
  if (isExample && ts.isIfStatement(stmt) && stmt.expression.getText(sf) === "import.meta.main") return;
  const msg = isExample
    ? "examples/*/src/index.ts may only import, export, and run import.meta.main"
    : "packages/*/src/index.ts must be pure export barrel";
  addNodeIssue(sf, relPath, stmt, "layer-barrel", msg, issues);
}

export function checkLayerContracts(
  sf: ts.SourceFile,
  rootDir: string,
  relPath: string,
  checker: ts.TypeChecker,
  issues: GateIssue[],
): void {
  if (!isProductSrc(relPath)) return;
  const isIndex = classifySrcRole(relPath) === "index";
  for (const stmt of sf.statements) {
    if (isIndex) {
      checkIndexStatement(sf, rootDir, relPath, stmt, issues);
      continue;
    }
    if (ts.isImportDeclaration(stmt)) checkImportAliases(sf, relPath, stmt, issues);
    else if (ts.isImportEqualsDeclaration(stmt)) addNodeIssue(sf, relPath, stmt, "no-import-alias", "import-equals forbidden", issues);
    else if (ts.isExportAssignment(stmt)) addNodeIssue(sf, relPath, stmt, "no-reexport", "export assignment forbidden", issues);
    else if (ts.isExportDeclaration(stmt)) checkNonIndexExport(sf, relPath, stmt, checker, issues);
    else if (ts.isVariableStatement(stmt)) checkVarValueAlias(sf, relPath, stmt, checker, issues);
    else checkTypePassThrough(sf, relPath, stmt, checker, issues);
  }
}


--- scripts/gate/layers.ts ---

import { extname, relative } from "node:path";
import { CODE_EXTS, type GateIssue, isProductSrc } from "./types";

type SrcRole = "index" | "types" | "wire" | "core";

export function classifySrcRole(relPath: string): SrcRole | null {
  if (/^(?:packages|examples)\/[^/]+\/src\/index\.ts$/.test(relPath)) return "index";
  if (relPath.endsWith(".types.ts")) return "types";
  if (relPath.endsWith(".wire.ts")) return "wire";
  if (relPath.endsWith(".core.ts")) return "core";
  return null;
}

function pushLayerIssue(file: string, rule: string, message: string, issues: GateIssue[]): void {
  issues.push({ file, line: 1, col: 1, rule, message });
}

function validatePair(fromFile: string, role: SrcRole, target: string, targetRole: SrcRole, issues: GateIssue[]): void {
  switch (role) {
    case "types":
      if (targetRole !== "types") pushLayerIssue(fromFile, "layer-boundary", `*.types.ts cannot import '${target}'`, issues);
      return;
    case "core":
      if (targetRole !== "types")
        pushLayerIssue(fromFile, "core-isolation", `*.core.ts cannot import '${target}' (only *.types.ts allowed)`, issues);
      return;
    case "wire":
      if (targetRole === "index") pushLayerIssue(fromFile, "layer-boundary", `*.wire.ts cannot import '${target}'`, issues);
      return;
    case "index":
      if (targetRole === "core")
        pushLayerIssue(fromFile, "layer-boundary", `src/index.ts cannot import '${target}' directly; expose via *.wire.ts`, issues);
  }
}

function checkRoleEdges(relPath: string, role: SrcRole, targets: ReadonlySet<string> | undefined, issues: GateIssue[]): void {
  if (targets === undefined) return;
  for (const target of targets) {
    if (!isProductSrc(target)) continue;
    const targetRole = classifySrcRole(target);
    if (targetRole !== null) validatePair(relPath, role, target, targetRole, issues);
  }
}

function collectReachable(seeds: readonly string[], valueEdges: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const seen = new Set<string>(seeds);
  const queue = [...seeds];
  while (queue.length > 0) {
    const curr = queue.pop();
    if (curr === undefined) continue;
    for (const next of valueEdges.get(curr) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

export function collectProductSrcFiles(rootDir: string, allFiles: readonly string[]): string[] {
  const out: string[] = [];
  for (const filePath of allFiles) {
    const rel = relative(rootDir, filePath).replaceAll("\\", "/");
    if (isProductSrc(rel) && CODE_EXTS.has(extname(rel))) out.push(rel);
  }
  return out;
}

export function checkLayerArchitecture(
  productFiles: readonly string[],
  edges: ReadonlyMap<string, ReadonlySet<string>>,
  valueEdges: ReadonlyMap<string, ReadonlySet<string>>,
  issues: GateIssue[],
): void {
  const reachable = collectReachable(
    productFiles.filter((f) => classifySrcRole(f) === "index"),
    valueEdges,
  );
  for (const relPath of productFiles) {
    const role = classifySrcRole(relPath);
    if (role === null) {
      pushLayerIssue(relPath, "layer-naming", "src file must be src/index.ts, *.types.ts, *.wire.ts, or *.core.ts", issues);
      continue;
    }
    checkRoleEdges(relPath, role, edges.get(relPath), issues);
    if ((role === "core" || role === "wire") && !reachable.has(relPath)) {
      const rule = role === "core" ? "unused-core" : "unused-wire";
      pushLayerIssue(relPath, rule, `unused *.${role}.ts; unreachable from src/index.ts`, issues);
    }
  }
}


--- scripts/gate/pure-checks.ts ---

import ts from "typescript";
import { resolvePackageContext } from "./boundaries";
import { type GateIssue, MUTATING_METHODS, addNodeIssue, isProductSrc } from "./types";

function getRootIdent(expr: ts.Expression): ts.Identifier | null {
  let curr: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(curr) || ts.isElementAccessExpression(curr)) curr = curr.expression;
  return ts.isIdentifier(curr) ? curr : null;
}

function enclosingFunction(node: ts.Node): ts.Node | null {
  let curr: ts.Node | undefined = node.parent;
  while (curr !== undefined) {
    if (ts.isFunctionLike(curr)) return curr;
    curr = curr.parent;
  }
  return null;
}

function isLocalMutableBinding(ident: ts.Identifier, fnScope: ts.Node | null, checker: ts.TypeChecker): boolean {
  if (fnScope === null) return false;
  const decls = checker.getSymbolAtLocation(ident)?.getDeclarations();
  if (decls === undefined || decls.length === 0) return false;
  return decls.every((d) => ts.isVariableDeclaration(d) && enclosingFunction(d) === fnScope);
}

function assignableRootOf(expr: ts.Expression): ts.Identifier | null {
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) return getRootIdent(expr);
  if (ts.isIdentifier(expr)) return expr;
  return null;
}

function checkAssignmentMutation(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.Node,
  fnScope: ts.Node | null,
  checker: ts.TypeChecker,
  issues: GateIssue[],
): void {
  if (!ts.isBinaryExpression(node)) return;
  const isAssignment = node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  if (!isAssignment) return;
  const root = assignableRootOf(node.left);
  if (root !== null && !isLocalMutableBinding(root, fnScope, checker))
    addNodeIssue(sf, relPath, node, "pure-immutability", `non-local mutation of '${root.text}' forbidden`, issues);
}

function checkMutatingCall(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.Node,
  fnScope: ts.Node | null,
  checker: ts.TypeChecker,
  issues: GateIssue[],
): void {
  if (!ts.isCallExpression(node)) return;
  if (!ts.isPropertyAccessExpression(node.expression)) return;
  if (!MUTATING_METHODS.has(node.expression.name.text)) return;
  const root = getRootIdent(node.expression.expression);
  if (root !== null && !isLocalMutableBinding(root, fnScope, checker)) {
    addNodeIssue(
      sf,
      relPath,
      node,
      "pure-immutability",
      `mutating call '.${node.expression.name.text}' on non-local '${root.text}' forbidden`,
      issues,
    );
  }
}

function checkPureMutation(sf: ts.SourceFile, relPath: string, node: ts.Node, checker: ts.TypeChecker, issues: GateIssue[]): void {
  const fnScope = enclosingFunction(node);
  checkAssignmentMutation(sf, relPath, node, fnScope, checker, issues);
  checkMutatingCall(sf, relPath, node, fnScope, checker, issues);
}

function checkModuleStateDecl(sf: ts.SourceFile, relPath: string, node: ts.VariableStatement, issues: GateIssue[]): void {
  const isMutDecl = (node.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== ts.NodeFlags.Const;
  if (isMutDecl) addNodeIssue(sf, relPath, node, "pure-no-module-state", "module-scope let/var forbidden in pure core", issues);
  for (const d of node.declarationList.declarations) {
    if (
      d.initializer !== undefined &&
      ts.isNewExpression(d.initializer) &&
      ts.isIdentifier(d.initializer.expression) &&
      (d.initializer.expression.text === "Map" || d.initializer.expression.text === "Set")
    ) {
      addNodeIssue(
        sf,
        relPath,
        d,
        "pure-no-module-state",
        `module-scope new ${d.initializer.expression.text} forbidden in pure core`,
        issues,
      );
    }
  }
}

function elseIfDepth(stmt: ts.IfStatement): number {
  let depth = 1;
  let curr: ts.Statement | undefined = stmt.elseStatement;
  while (curr !== undefined && ts.isIfStatement(curr)) {
    depth++;
    curr = curr.elseStatement;
  }
  return depth;
}

function recordSwitchUnion(
  node: ts.SwitchStatement,
  relPath: string,
  checker: ts.TypeChecker,
  unionSwitches: Map<string, Set<string>>,
): void {
  const caseCount = node.caseBlock.clauses.filter((c) => ts.isCaseClause(c)).length;
  if (caseCount < 3) return;
  const exprType = checker.getTypeAtLocation(node.expression);
  if (!exprType.isUnion()) return;
  const sig = checker.typeToString(exprType);
  const files = unionSwitches.get(sig) ?? new Set<string>();
  files.add(relPath);
  unionSwitches.set(sig, files);
}

export function checkPureAndPolymorphism(
  sf: ts.SourceFile,
  rootDir: string,
  relPath: string,
  checker: ts.TypeChecker,
  unionSwitches: Map<string, Set<string>>,
  issues: GateIssue[],
): void {
  const pkg = resolvePackageContext(rootDir, sf.fileName);
  const inSrc = isProductSrc(relPath);
  const isPureSrc = pkg?.isPure && inSrc;
  if (!isPureSrc && !inSrc) return;
  const visit = (node: ts.Node): void => {
    if (isPureSrc) {
      checkPureMutation(sf, relPath, node, checker, issues);
      if (ts.isVariableStatement(node) && ts.isSourceFile(node.parent)) checkModuleStateDecl(sf, relPath, node, issues);
    }
    if (inSrc && ts.isSwitchStatement(node)) recordSwitchUnion(node, relPath, checker, unionSwitches);
    if (
      inSrc &&
      ts.isIfStatement(node) &&
      !(ts.isIfStatement(node.parent) && node.parent.elseStatement === node) &&
      elseIfDepth(node) >= 4
    ) {
      addNodeIssue(sf, relPath, node, "prefer-polymorphism", "4+ branch if/else-if chain; use dispatch map or exhaustive switch", issues);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

export function reportMultiFileUnionSwitches(unionSwitches: ReadonlyMap<string, ReadonlySet<string>>, issues: GateIssue[]): void {
  for (const [sig, files] of unionSwitches) {
    if (files.size < 2) continue;
    const first = [...files][0];
    if (first !== undefined)
      issues.push({
        file: first,
        line: 1,
        col: 1,
        rule: "prefer-polymorphism",
        message: `union (${sig}) switched across ${files.size} files; use dispatch table`,
      });
  }
}


--- scripts/gate/quality-checks.ts ---

import ts from "typescript";
import { FORBIDDEN_PROTO_KEYS, type GateIssue, TRANSPORT_CONSOLE_ALLOW, addNodeIssue, isProductSrc, isTestPath } from "./types";

const STUB_PATTERN = /\b(?:TODO|FIXME|XXX|HACK)\b|not implemented/i;

function isFuncLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node)
  );
}

function isLogicalBinary(node: ts.Node): boolean {
  if (!ts.isBinaryExpression(node)) return false;
  const k = node.operatorToken.kind;
  return k === ts.SyntaxKind.AmpersandAmpersandToken || k === ts.SyntaxKind.BarBarToken || k === ts.SyntaxKind.QuestionQuestionToken;
}

function isBranchNode(node: ts.Node): boolean {
  if (ts.isIfStatement(node) || ts.isConditionalExpression(node) || ts.isCaseClause(node) || ts.isCatchClause(node)) return true;
  return (
    ts.isForStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    isLogicalBinary(node)
  );
}

function countFnMetrics(body: ts.Node): { statements: number; branches: number } {
  let statements = 0;
  let branches = 1;
  const walk = (node: ts.Node): void => {
    if (isFuncLike(node)) return;
    if (ts.isStatement(node) && !ts.isBlock(node)) statements++;
    if (isBranchNode(node)) branches++;
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(body, walk);
  return { statements, branches };
}

function endsWithReturnOrThrow(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true;
  if (!ts.isBlock(stmt) || stmt.statements.length === 0) return false;
  const last = stmt.statements[stmt.statements.length - 1];
  return last !== undefined && (ts.isReturnStatement(last) || ts.isThrowStatement(last));
}

function isSingleBoolReturn(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt) && stmt.expression !== undefined) {
    return stmt.expression.kind === ts.SyntaxKind.TrueKeyword || stmt.expression.kind === ts.SyntaxKind.FalseKeyword;
  }
  if (!ts.isBlock(stmt) || stmt.statements.length !== 1) return false;
  const only = stmt.statements[0];
  return only !== undefined && isSingleBoolReturn(only);
}

function checkStatementPair(sf: ts.SourceFile, relPath: string, curr: ts.Statement, next: ts.Statement, issues: GateIssue[]): void {
  if (!ts.isVariableStatement(curr) || !ts.isReturnStatement(next) || next.expression === undefined) return;
  const decl = curr.declarationList.declarations[0];
  if (curr.declarationList.declarations.length !== 1 || decl === undefined || !ts.isIdentifier(decl.name) || decl.initializer === undefined)
    return;
  if (ts.isIdentifier(next.expression) && next.expression.text === decl.name.text) {
    addNodeIssue(sf, relPath, curr, "fewest-loc", `inline return of '${decl.name.text}'`, issues);
  }
}

function checkBlockControl(sf: ts.SourceFile, relPath: string, block: ts.Block, issues: GateIssue[]): void {
  for (let i = 0; i + 1 < block.statements.length; i++) {
    const curr = block.statements[i];
    const next = block.statements[i + 1];
    if (curr === undefined || next === undefined) continue;
    checkStatementPair(sf, relPath, curr, next, issues);
  }
}

function checkArrowOneline(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isArrowFunction(node) || !ts.isBlock(node.body) || node.body.statements.length !== 1) return;
  const only = node.body.statements[0];
  if (only !== undefined && ts.isReturnStatement(only) && only.expression !== undefined) {
    addNodeIssue(sf, relPath, node, "oneline-first", "use concise arrow expression without { return }", issues);
  }
}

function checkTernaryNesting(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  const nested =
    ts.isConditionalExpression(node) &&
    (ts.isConditionalExpression(node.whenTrue) || ts.isConditionalExpression(node.whenFalse) || ts.isConditionalExpression(node.condition));
  if (nested) addNodeIssue(sf, relPath, node, "no-nested-ternary", "nested ternary forbidden", issues);
}

function checkIfStatementHygiene(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isIfStatement(node) || node.elseStatement === undefined) return;
  if (isSingleBoolReturn(node.thenStatement) && isSingleBoolReturn(node.elseStatement)) {
    addNodeIssue(sf, relPath, node, "fewest-loc", "return boolean expression directly", issues);
  } else if (endsWithReturnOrThrow(node.thenStatement)) {
    addNodeIssue(sf, relPath, node.elseStatement, "fewest-loc", "redundant else after return/throw", issues);
  }
}

function checkControlHygiene(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (ts.isBlock(node)) checkBlockControl(sf, relPath, node, issues);
  checkArrowOneline(sf, relPath, node, issues);
  checkTernaryNesting(sf, relPath, node, issues);
  checkIfStatementHygiene(sf, relPath, node, issues);
}

function checkNewExpressionSink(sf: ts.SourceFile, relPath: string, node: ts.NewExpression, issues: GateIssue[]): void {
  if (!ts.isIdentifier(node.expression)) return;
  if (node.expression.text === "Function") addNodeIssue(sf, relPath, node, "security-sink", "new Function forbidden", issues);
  if (node.expression.text !== "RegExp") return;
  const arg = node.arguments?.[0];
  if (arg === undefined || (!ts.isStringLiteral(arg) && !ts.isNoSubstitutionTemplateLiteral(arg))) {
    addNodeIssue(sf, relPath, node, "security-static-regex", "dynamic RegExp forbidden", issues);
  }
}

function checkSecuritySinks(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "eval") {
    addNodeIssue(sf, relPath, node, "security-sink", "eval forbidden", issues);
    return;
  }
  if (ts.isNewExpression(node)) {
    checkNewExpressionSink(sf, relPath, node, issues);
    return;
  }
  if (
    ts.isPropertyAssignment(node) &&
    ts.isIdentifier(node.name) &&
    node.name.text === "shell" &&
    node.initializer.kind === ts.SyntaxKind.TrueKeyword
  ) {
    addNodeIssue(sf, relPath, node, "security-sink", "shell: true forbidden", issues);
  }
}

function checkProtoAndCatch(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (ts.isCatchClause(node) && node.block.statements.length === 0)
    addNodeIssue(sf, relPath, node, "observability", "empty catch block forbidden", issues);
  if (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteral(node.argumentExpression) &&
    FORBIDDEN_PROTO_KEYS.has(node.argumentExpression.text)
  ) {
    addNodeIssue(sf, relPath, node, "security-proto", `forbidden proto key '${node.argumentExpression.text}'`, issues);
  }
  if (
    ts.isPropertyAssignment(node) &&
    (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
    FORBIDDEN_PROTO_KEYS.has(node.name.text)
  ) {
    addNodeIssue(sf, relPath, node, "security-proto", `forbidden proto key '${node.name.text}'`, issues);
  }
}

function isTrivialExpression(e: ts.Expression): boolean {
  if (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined")) return true;
  if (ts.isObjectLiteralExpression(e) && e.properties.length === 0) return true;
  return ts.isArrayLiteralExpression(e) && e.elements.length === 0;
}

function isTrivialStubReturn(body: ts.ConciseBody): boolean {
  if (!ts.isBlock(body)) return body.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(body) && body.text === "undefined");
  if (body.statements.length === 0) return true;
  if (body.statements.length !== 1) return false;
  const only = body.statements[0];
  if (only === undefined || !ts.isReturnStatement(only) || only.expression === undefined) return false;
  return isTrivialExpression(only.expression);
}

function checkConsoleChannel(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression) || TRANSPORT_CONSOLE_ALLOW.has(relPath)) return;
  const isStdout = (node.expression.text === "process" || node.expression.text === "Bun") && node.name.text === "stdout";
  if (node.expression.text === "console" || isStdout)
    addNodeIssue(sf, relPath, node, "observability-channel", "console/stdout restricted to transport adapters", issues);
}

function checkThrowObservability(sf: ts.SourceFile, relPath: string, node: ts.Node, inScaffold: boolean, issues: GateIssue[]): void {
  if (!ts.isThrowStatement(node) || !ts.isNewExpression(node.expression) || !ts.isIdentifier(node.expression.expression)) return;
  const errName = node.expression.expression.text;
  if (errName === "Error") addNodeIssue(sf, relPath, node, "observability-error", "throw typed domain error instead of raw Error", issues);
  if (errName === "UnimplementedError" && (!inScaffold || !relPath.endsWith(".core.ts"))) {
    const msg = inScaffold ? "UnimplementedError only allowed in *.core.ts" : "UnimplementedError forbidden outside scaffold";
    addNodeIssue(sf, relPath, node, "no-stubs", msg, issues);
  }
}

function checkStubMarkers(sf: ts.SourceFile, relPath: string, node: ts.Node, inScaffold: boolean, issues: GateIssue[]): void {
  const isLiteral = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
  if (!inScaffold && isLiteral && STUB_PATTERN.test(node.text)) {
    addNodeIssue(sf, relPath, node, "no-stubs", "stub marker literal forbidden", issues);
  }
  if (
    ts.isStringLiteral(node) &&
    (node.text === "DYFR" || node.text === "DYFI") &&
    !relPath.startsWith("packages/contracts/src/store.types.ts")
  ) {
    addNodeIssue(sf, relPath, node, "ssot-magic", "'DYFR'/'DYFI' magic literal belongs solely in @dyffr/contracts", issues);
  }
}

function checkSrcObservabilityAndStubs(sf: ts.SourceFile, relPath: string, node: ts.Node, inScaffold: boolean, issues: GateIssue[]): void {
  checkConsoleChannel(sf, relPath, node, issues);
  checkThrowObservability(sf, relPath, node, inScaffold, issues);
  checkStubMarkers(sf, relPath, node, inScaffold, issues);
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body !== undefined && isTrivialStubReturn(node.body)) {
    addNodeIssue(
      sf,
      relPath,
      node,
      "no-silent-stubs",
      "silent stub/empty function forbidden; implement or throw UnimplementedError in scaffold",
      issues,
    );
  }
}

export function checkQualityInSourceFile(sf: ts.SourceFile, relPath: string, scaffoldDirs: ReadonlySet<string>, issues: GateIssue[]): void {
  const lineLimit = isTestPath(relPath) ? 400 : 250;
  const lines = sf.text.split("\n").length;
  if (lines > lineLimit)
    issues.push({ file: relPath, line: lineLimit + 1, col: 1, rule: "srp-file-size", message: `file ${lines} lines exceeds ${lineLimit}` });
  const inSrc = isProductSrc(relPath);
  const inScaffold = [...scaffoldDirs].some((dir) => relPath.startsWith(`${dir}/`));
  const visit = (node: ts.Node): void => {
    if (isFuncLike(node) && node.body !== undefined) {
      const { statements, branches } = countFnMetrics(node.body);
      if (statements > 35) addNodeIssue(sf, relPath, node, "srp-fn-size", `function has ${statements} statements (max 35)`, issues);
      if (branches > 12) addNodeIssue(sf, relPath, node, "srp-complexity", `function has ${branches} branches (max 12)`, issues);
    }
    checkControlHygiene(sf, relPath, node, issues);
    checkSecuritySinks(sf, relPath, node, issues);
    checkProtoAndCatch(sf, relPath, node, issues);
    if (inSrc) checkSrcObservabilityAndStubs(sf, relPath, node, inScaffold, issues);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}


--- scripts/gate/scaffolds.ts ---

import { readFileSync } from "node:fs";
import { relative } from "node:path";
import ts from "typescript";
import { resolvePackageContext } from "./boundaries";
import { ALLOWED_WORKSPACE_DEPS, BANNED_NPM_DEPS, type GateIssue } from "./types";

export function parseJsonObject(filePath: string): ts.ObjectLiteralExpression | null {
  const sf = ts.parseJsonText(filePath, readFileSync(filePath, "utf8"));
  const stmt = sf.statements[0];
  return stmt !== undefined && ts.isExpressionStatement(stmt) && ts.isObjectLiteralExpression(stmt.expression) ? stmt.expression : null;
}

export function getJsonProp(obj: ts.ObjectLiteralExpression, key: string): ts.Expression | null {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && ts.isStringLiteral(prop.name) && prop.name.text === key) return prop.initializer;
  }
  return null;
}

function readAllDepsFromPkgJson(obj: ts.ObjectLiteralExpression): string[] {
  const deps: string[] = [];
  for (const section of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    const val = getJsonProp(obj, section);
    if (val === null || !ts.isObjectLiteralExpression(val)) continue;
    for (const dep of val.properties) if (ts.isPropertyAssignment(dep) && ts.isStringLiteral(dep.name)) deps.push(dep.name.text);
  }
  return deps;
}

export function collectScaffoldsAndCheckPkgJson(
  rootDir: string,
  files: readonly string[],
  strict: boolean,
  issues: GateIssue[],
): Set<string> {
  const scaffoldDirs = new Set<string>();
  for (const filePath of files) {
    const rel = relative(rootDir, filePath).replaceAll("\\", "/");
    if (!rel.endsWith("/package.json")) continue;
    const pkg = resolvePackageContext(rootDir, filePath);
    const obj = parseJsonObject(filePath);
    if (pkg === null || obj === null) continue;
    const hasScaffold = getJsonProp(obj, "dyffrScaffold")?.kind === ts.SyntaxKind.TrueKeyword;
    if (hasScaffold) {
      if (strict)
        issues.push({
          file: rel,
          line: 1,
          col: 1,
          rule: "scaffold-not-allowed",
          message: `${pkg.key} retains dyffrScaffold under --strict`,
        });
      scaffoldDirs.add(pkg.dirPrefix);
    }
    const allowed = ALLOWED_WORKSPACE_DEPS[pkg.key];
    for (const dep of readAllDepsFromPkgJson(obj)) {
      if (BANNED_NPM_DEPS.has(dep))
        issues.push({ file: rel, line: 1, col: 1, rule: "native-first", message: `banned non-native dep ${dep}` });
      else if (dep.startsWith("@dyffr/") && allowed !== undefined && !allowed.includes(dep)) {
        issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkg.key} must not depend on ${dep}` });
      }
    }
  }
  return scaffoldDirs;
}

function visitCycle(node: string, edges: ReadonlyMap<string, ReadonlySet<string>>, color: Map<string, number>, issues: GateIssue[]): void {
  color.set(node, 1);
  for (const next of edges.get(node) ?? []) {
    const c = color.get(next) ?? 0;
    if (c === 1) issues.push({ file: node, line: 1, col: 1, rule: "no-circular-imports", message: `circular dependency -> ${next}` });
    else if (c === 0) visitCycle(next, edges, color, issues);
  }
  color.set(node, 2);
}

export function checkCycles(edges: ReadonlyMap<string, ReadonlySet<string>>, issues: GateIssue[]): void {
  const color = new Map<string, number>();
  for (const file of edges.keys()) if ((color.get(file) ?? 0) === 0) visitCycle(file, edges, color, issues);
}


--- scripts/gate/test-checks.ts ---

import ts from "typescript";
import { type GateIssue, MOCK_TEST_IMPORTS, SKIP_TEST_PROPS, WEAK_MATCHERS, addNodeIssue, isTestPath } from "./types";

const TEST_RUNNERS: ReadonlySet<string> = new Set(["test", "it"]);
const TEST_MODIFIABLE: ReadonlySet<string> = new Set(["test", "it", "describe"]);
const EQUIVALENCE_MATCHERS: ReadonlySet<string> = new Set(["toBe", "toEqual", "toStrictEqual"]);

function isLiteralExpr(node: ts.Expression): boolean {
  if (ts.isStringLiteral(node) || ts.isNumericLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return true;
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword)
    return true;
  return ts.isIdentifier(node) && node.text === "undefined";
}

function isExpectCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "expect";
}

function hasAssertionsCountCall(body: ts.Node): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression)) {
      if (n.expression.expression.text === "expect" && n.expression.name.text === "assertions") found = true;
    }
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(body, walk);
  return found;
}

function hasRealAssert(body: ts.Node): boolean {
  let count = 0;
  const walk = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      (n.expression.text === "expect" || n.expression.text.startsWith("assert"))
    )
      count++;
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(body, walk);
  return count > 0;
}

function isInsideCatch(node: ts.Node, stopAt: ts.Node): boolean {
  let curr: ts.Node | undefined = node.parent;
  while (curr !== undefined && curr !== stopAt) {
    if (ts.isCatchClause(curr)) return true;
    curr = curr.parent;
  }
  return false;
}

function checkExpectStatement(
  sf: ts.SourceFile,
  relPath: string,
  expectNode: ts.CallExpression,
  outerTest: ts.Node,
  hasAssertCount: boolean,
  issues: GateIssue[],
): void {
  const subject = expectNode.arguments[0];
  if (subject !== undefined && isLiteralExpr(subject))
    addNodeIssue(sf, relPath, expectNode, "no-fake-tests", "expect() subject cannot be a literal constant", issues);
  if (isInsideCatch(expectNode, outerTest) && !hasAssertCount) {
    addNodeIssue(sf, relPath, expectNode, "no-shallow-tests", "expect() in catch requires expect.assertions(N) or use .toThrow()", issues);
  }
  const outer = expectNode.parent;
  if (!ts.isPropertyAccessExpression(outer) || !ts.isCallExpression(outer.parent)) return;
  const matcher = outer.name.text;
  if (WEAK_MATCHERS.has(matcher))
    addNodeIssue(sf, relPath, outer, "no-shallow-tests", `weak matcher .${matcher}() forbidden; assert concrete value`, issues);
  const rhs = outer.parent.arguments[0];
  if (subject !== undefined && rhs !== undefined && EQUIVALENCE_MATCHERS.has(matcher) && subject.getText(sf) === rhs.getText(sf)) {
    addNodeIssue(sf, relPath, outer.parent, "no-fake-tests", "tautological identical-side assertion forbidden", issues);
  }
}

function checkBunTestImport(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== "bun:test") return;
  const named = node.importClause?.namedBindings;
  if (named === undefined || !ts.isNamedImports(named)) return;
  for (const spec of named.elements) {
    if (MOCK_TEST_IMPORTS.has(spec.name.text))
      addNodeIssue(sf, relPath, spec, "no-mock-slop", `'${spec.name.text}' import forbidden; use real adapters`, issues);
  }
}

function checkMockAndSkipProps(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression)) return;
  if (node.expression.text === "mock" && node.name.text === "module")
    addNodeIssue(sf, relPath, node, "no-mock-slop", "mock.module forbidden", issues);
  if (TEST_MODIFIABLE.has(node.expression.text) && SKIP_TEST_PROPS.has(node.name.text)) {
    addNodeIssue(sf, relPath, node, "no-skipped-tests", `${node.expression.text}.${node.name.text} forbidden`, issues);
  }
}

function checkTestImportsAndSkips(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  checkBunTestImport(sf, relPath, node, issues);
  checkMockAndSkipProps(sf, relPath, node, issues);
}

function inspectTestCallback(sf: ts.SourceFile, relPath: string, fn: ts.FunctionLikeDeclaration, issues: GateIssue[]): void {
  if (fn.body === undefined) return;
  if (!hasRealAssert(fn.body)) addNodeIssue(sf, relPath, fn, "no-empty-tests", "test block must invoke expect() or assert*()", issues);
  const hasAssertCount = hasAssertionsCountCall(fn.body);
  const walk = (node: ts.Node): void => {
    if (isExpectCall(node)) checkExpectStatement(sf, relPath, node, fn, hasAssertCount, issues);
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(fn.body, walk);
}

export function checkTestsInSourceFile(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  if (!isTestPath(relPath)) return;
  const visit = (node: ts.Node): void => {
    checkTestImportsAndSkips(sf, relPath, node, issues);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && TEST_RUNNERS.has(node.expression.text)) {
      const cb = node.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
      if (cb !== undefined) inspectTestCallback(sf, relPath, cb, issues);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}


--- scripts/gate/type-checks.ts ---

import ts from "typescript";
import { checkTypeNode, containsAnyOrUnknown } from "./type-core";
import { type GateIssue, addNodeIssue } from "./types";

interface TypeCheckCtx {
  sf: ts.SourceFile;
  relPath: string;
  checker: ts.TypeChecker;
  cache: Map<ts.Type, "any" | "unknown" | "clean">;
  issues: GateIssue[];
}

function reportTypeAt(ctx: TypeCheckCtx, node: ts.Node, context: string): void {
  checkTypeNode(ctx.sf, ctx.relPath, ctx.checker, node, context, ctx.cache, ctx.issues);
}

function checkCallTypes(ctx: TypeCheckCtx, node: ts.CallExpression | ts.NewExpression): void {
  reportTypeAt(ctx, node.expression, "call target");
  for (const arg of node.arguments ?? []) reportTypeAt(ctx, arg, "call argument");
  for (const typeArg of node.typeArguments ?? []) reportTypeAt(ctx, typeArg, "type argument");
}

function isThenable(type: ts.Type): boolean {
  return type.isUnion() ? type.types.some(isThenable) : type.getProperty("then") !== undefined;
}

function checkBindingPatternElements(ctx: TypeCheckCtx, name: ts.ObjectBindingPattern | ts.ArrayBindingPattern, context: string): void {
  for (const el of name.elements) {
    if (ts.isOmittedExpression(el)) continue;
    reportTypeAt(ctx, el, context);
    if (ts.isObjectBindingPattern(el.name) || ts.isArrayBindingPattern(el.name)) checkBindingPatternElements(ctx, el.name, context);
  }
}

function checkNamedDeclaration(ctx: TypeCheckCtx, node: ts.Node, name: ts.BindingName, context: string): void {
  if (ts.isIdentifier(name)) {
    reportTypeAt(ctx, node, context);
    return;
  }
  checkBindingPatternElements(ctx, name, context);
}

function checkTypeAssertions(ctx: TypeCheckCtx, node: ts.Node): boolean {
  if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) {
    addNodeIssue(
      ctx.sf,
      ctx.relPath,
      node,
      "no-type-assertions",
      "type casting and non-null assertions forbidden; narrow with type guards or satisfies",
      ctx.issues,
    );
    return true;
  }
  if (ts.isSatisfiesExpression(node)) {
    reportTypeAt(ctx, node, "satisfies target");
    reportTypeAt(ctx, node.expression, "satisfies source");
    return true;
  }
  return false;
}

function checkOtherDeclAndExprTypes(ctx: TypeCheckCtx, node: ts.Node): void {
  if (checkTypeAssertions(ctx, node)) return;
  if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node) || ts.isIndexSignatureDeclaration(node)) {
    reportTypeAt(ctx, node, "property/index signature");
    return;
  }
  if (ts.isTypeAliasDeclaration(node)) {
    reportTypeAt(ctx, node, "type alias");
    return;
  }
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    reportTypeAt(ctx, node.expression, "property/element receiver");
  }
}

function checkDeclAndExprTypes(ctx: TypeCheckCtx, node: ts.Node): void {
  if (ts.isVariableDeclaration(node) && !ts.isCatchClause(node.parent)) {
    checkNamedDeclaration(ctx, node, node.name, "variable declaration");
    return;
  }
  if (ts.isParameter(node)) {
    checkNamedDeclaration(ctx, node, node.name, "parameter");
    return;
  }
  checkOtherDeclAndExprTypes(ctx, node);
}

function checkFunctionLikeType(ctx: TypeCheckCtx, node: ts.SignatureDeclaration): void {
  const sig = ctx.checker.getSignatureFromDeclaration(node);
  if (sig === undefined) return;
  const found = containsAnyOrUnknown(ctx.checker.getReturnTypeOfSignature(sig), ctx.checker, node, new Set(), ctx.cache);
  if (found !== null) addNodeIssue(ctx.sf, ctx.relPath, node, "no-any-or-unknown", `forbidden '${found}' return type`, ctx.issues);
}

function checkFloatingPromise(ctx: TypeCheckCtx, node: ts.Node): void {
  if (!ts.isExpressionStatement(node) || ts.isVoidExpression(node.expression)) return;
  if (!isThenable(ctx.checker.getTypeAtLocation(node.expression))) return;
  addNodeIssue(
    ctx.sf,
    ctx.relPath,
    node.expression,
    "no-floating-promises",
    "floating Promise must be awaited, returned, or void-prefixed",
    ctx.issues,
  );
}

export function checkTypesAndPromises(
  sf: ts.SourceFile,
  relPath: string,
  checker: ts.TypeChecker,
  cache: Map<ts.Type, "any" | "unknown" | "clean">,
  issues: GateIssue[],
): void {
  const ctx: TypeCheckCtx = { sf, relPath, checker, cache, issues };
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      addNodeIssue(sf, relPath, node, "no-any-or-unknown", "explicit 'any' is forbidden", issues);
      return;
    }
    if (node.kind === ts.SyntaxKind.UnknownKeyword) {
      addNodeIssue(sf, relPath, node, "no-any-or-unknown", "explicit 'unknown' is forbidden", issues);
      return;
    }
    checkFloatingPromise(ctx, node);
    if (ts.isFunctionLike(node)) checkFunctionLikeType(ctx, node);
    else if (ts.isCallExpression(node) || ts.isNewExpression(node)) checkCallTypes(ctx, node);
    else checkDeclAndExprTypes(ctx, node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}


--- scripts/gate/type-core.ts ---

import ts from "typescript";
import { type GateIssue, addNodeIssue } from "./types";

const TRIVIAL_FLAGS: number =
  ts.TypeFlags.StringLike |
  ts.TypeFlags.NumberLike |
  ts.TypeFlags.BooleanLike |
  ts.TypeFlags.Void |
  ts.TypeFlags.Undefined |
  ts.TypeFlags.Null |
  ts.TypeFlags.Never |
  ts.TypeFlags.BigIntLike |
  ts.TypeFlags.ESSymbolLike;

function isObjectType(type: ts.Type): type is ts.ObjectType {
  return (type.flags & ts.TypeFlags.Object) !== 0;
}

function isTypeReference(type: ts.Type): type is ts.TypeReference {
  return isObjectType(type) && (type.objectFlags & ts.ObjectFlags.Reference) !== 0;
}

function isUserDeclaredType(type: ts.Type): boolean {
  const decls = (type.getSymbol() ?? type.aliasSymbol)?.getDeclarations();
  if (decls === undefined || decls.length === 0) return true;
  return decls.some(
    (d) => !d.getSourceFile().fileName.includes("/node_modules/") && !d.getSourceFile().fileName.includes("\\node_modules\\"),
  );
}

function checkTypeList(
  types: readonly ts.Type[],
  checker: ts.TypeChecker,
  anchor: ts.Node,
  seen: Set<ts.Type>,
  cache: Map<ts.Type, "any" | "unknown" | "clean">,
): "any" | "unknown" | null {
  for (const t of types) {
    const hit = containsAnyOrUnknown(t, checker, anchor, seen, cache);
    if (hit !== null) return hit;
  }
  return null;
}

function checkObjectMembers(
  type: ts.ObjectType,
  checker: ts.TypeChecker,
  anchor: ts.Node,
  seen: Set<ts.Type>,
  cache: Map<ts.Type, "any" | "unknown" | "clean">,
): "any" | "unknown" | null {
  for (const prop of checker.getPropertiesOfType(type)) {
    const hit = containsAnyOrUnknown(checker.getTypeOfSymbolAtLocation(prop, anchor), checker, anchor, seen, cache);
    if (hit !== null) return hit;
  }
  for (const indexInfo of checker.getIndexInfosOfType(type)) {
    const hit = containsAnyOrUnknown(indexInfo.type, checker, anchor, seen, cache);
    if (hit !== null) return hit;
  }
  for (const sig of checker.getSignaturesOfType(type, ts.SignatureKind.Call)) {
    const retHit = containsAnyOrUnknown(checker.getReturnTypeOfSignature(sig), checker, anchor, seen, cache);
    if (retHit !== null) return retHit;
    const paramTypes = sig.getParameters().map((p) => checker.getTypeOfSymbolAtLocation(p, anchor));
    const pHit = checkTypeList(paramTypes, checker, anchor, seen, cache);
    if (pHit !== null) return pHit;
  }
  return null;
}

function walkCompositeType(
  type: ts.Type,
  checker: ts.TypeChecker,
  anchor: ts.Node,
  cache: Map<ts.Type, "any" | "unknown" | "clean">,
  seen: Set<ts.Type>,
): "any" | "unknown" | null {
  let hit: "any" | "unknown" | null = null;
  if (type.isUnionOrIntersection()) hit = checkTypeList(type.types, checker, anchor, seen, cache);
  if (hit === null && type.aliasTypeArguments !== undefined) hit = checkTypeList(type.aliasTypeArguments, checker, anchor, seen, cache);
  if (hit === null && isTypeReference(type)) hit = checkTypeList(checker.getTypeArguments(type), checker, anchor, seen, cache);
  if (hit === null && isObjectType(type) && isUserDeclaredType(type)) hit = checkObjectMembers(type, checker, anchor, seen, cache);
  return hit;
}

export function containsAnyOrUnknown(
  type: ts.Type,
  checker: ts.TypeChecker,
  anchor: ts.Node,
  seen: Set<ts.Type>,
  cache: Map<ts.Type, "any" | "unknown" | "clean">,
): "any" | "unknown" | null {
  const cached = cache.get(type);
  if (cached !== undefined) return cached === "clean" ? null : cached;
  if ((type.flags & TRIVIAL_FLAGS) !== 0) {
    cache.set(type, "clean");
    return null;
  }
  if (seen.has(type)) return null;
  seen.add(type);
  if ((type.flags & ts.TypeFlags.Any) !== 0) {
    cache.set(type, "any");
    return "any";
  }
  if ((type.flags & ts.TypeFlags.Unknown) !== 0) {
    cache.set(type, "unknown");
    return "unknown";
  }
  const hit = walkCompositeType(type, checker, anchor, cache, seen);
  cache.set(type, hit ?? "clean");
  return hit;
}

export function checkTypeNode(
  sf: ts.SourceFile,
  relPath: string,
  checker: ts.TypeChecker,
  node: ts.Node,
  context: string,
  cache: Map<ts.Type, "any" | "unknown" | "clean">,
  issues: GateIssue[],
): void {
  const found = containsAnyOrUnknown(checker.getTypeAtLocation(node), checker, node, new Set(), cache);
  if (found !== null) addNodeIssue(sf, relPath, node, "no-any-or-unknown", `forbidden '${found}' type in ${context}`, issues);
}

const NAMED_DECL_GUARDS: readonly ((node: ts.Node) => node is ts.NamedDeclaration)[] = [
  ts.isPropertyAssignment,
  ts.isShorthandPropertyAssignment,
  ts.isPropertySignature,
  ts.isPropertyDeclaration,
  ts.isMethodSignature,
  ts.isMethodDeclaration,
  ts.isGetAccessorDeclaration,
  ts.isSetAccessorDeclaration,
  ts.isVariableDeclaration,
  ts.isParameter,
  ts.isFunctionDeclaration,
  ts.isFunctionExpression,
  ts.isClassDeclaration,
  ts.isClassExpression,
  ts.isInterfaceDeclaration,
  ts.isTypeAliasDeclaration,
  ts.isEnumDeclaration,
  ts.isEnumMember,
  ts.isModuleDeclaration,
  ts.isTypeParameterDeclaration,
  ts.isImportClause,
  ts.isImportSpecifier,
  ts.isNamespaceImport,
  ts.isExportSpecifier,
  ts.isNamespaceExport,
];

export function isPropertyOrDeclName(ident: ts.Identifier): boolean {
  const parent = ident.parent;
  if (parent === undefined) return false;
  if (ts.isBindingElement(parent)) return parent.propertyName === ident || parent.name === ident;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === ident;
  for (const guard of NAMED_DECL_GUARDS) {
    if (guard(parent)) return parent.name === ident;
  }
  return false;
}


--- scripts/gate/types.ts ---

import type ts from "typescript";

export interface GateIssue {
  file: string;
  line: number;
  col: number;
  rule: string;
  message: string;
}

export interface PackageContext {
  key: string;
  dirPrefix: string;
  root: string;
  isPure: boolean;
}

export const PURE_PACKAGE_DIRS: ReadonlySet<string> = new Set(["codec", "viewsig", "merkle"]);

export const CODE_EXTS: ReadonlySet<string> = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

export const TRANSPORT_CONSOLE_ALLOW: ReadonlySet<string> = new Set([
  "packages/cli/src/channel.core.ts",
  "packages/mcp/src/stdio.core.ts",
  "packages/mcp/src/http.core.ts",
]);

export const FORBIDDEN_PURE_GLOBALS: ReadonlySet<string> = new Set([
  "Bun",
  "Buffer",
  "Date",
  "Function",
  "WebSocket",
  "XMLHttpRequest",
  "clearImmediate",
  "clearInterval",
  "clearTimeout",
  "console",
  "crypto",
  "eval",
  "fetch",
  "globalThis",
  "performance",
  "process",
  "require",
  "setImmediate",
  "setInterval",
  "setTimeout",
]);

export const FORBIDDEN_NODE_BARE: ReadonlySet<string> = new Set([
  "buffer",
  "child_process",
  "crypto",
  "dgram",
  "events",
  "fs",
  "fs/promises",
  "http",
  "https",
  "net",
  "os",
  "path",
  "stream",
  "timers",
  "timers/promises",
  "url",
  "util",
  "worker_threads",
]);

export const NATIVE_REPLACED_NODE_IMPORTS: ReadonlySet<string> = new Set([
  "buffer",
  "child_process",
  "crypto",
  "http",
  "https",
  "node:buffer",
  "node:child_process",
  "node:crypto",
  "node:http",
  "node:https",
]);

export const BANNED_NPM_DEPS: ReadonlySet<string> = new Set([
  "@aws-sdk/client-s3",
  "axios",
  "better-sqlite3",
  "chalk",
  "chokidar",
  "commander",
  "date-fns",
  "dayjs",
  "dotenv",
  "express",
  "fast-glob",
  "fastify",
  "fs-extra",
  "glob",
  "got",
  "hono",
  "ioredis",
  "kleur",
  "koa",
  "lodash",
  "lodash-es",
  "minimist",
  "mkdirp",
  "moment",
  "nanoid",
  "node-fetch",
  "ora",
  "redis",
  "rimraf",
  "sqlite3",
  "underscore",
  "undici",
  "uuid",
  "ws",
  "yargs",
]);

export const MUTATING_METHODS: ReadonlySet<string> = new Set([
  "add",
  "clear",
  "copyWithin",
  "delete",
  "fill",
  "pop",
  "push",
  "reverse",
  "set",
  "shift",
  "sort",
  "splice",
  "unshift",
]);

export const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
export const WEAK_MATCHERS: ReadonlySet<string> = new Set(["toBeDefined", "toBeTruthy", "toBeFalsy", "toBeTypeOf"]);
export const MOCK_TEST_IMPORTS: ReadonlySet<string> = new Set(["mock", "spyOn"]);
export const SKIP_TEST_PROPS: ReadonlySet<string> = new Set(["skip", "todo", "only"]);

export const ALLOWED_WORKSPACE_DEPS: Record<string, readonly string[]> = {
  "@dyffr/contracts": [],
  "@dyffr/viewsig": ["@dyffr/contracts"],
  "@dyffr/codec": ["@dyffr/contracts", "@dyffr/viewsig"],
  "@dyffr/merkle": ["@dyffr/contracts", "@dyffr/codec"],
  "@dyffr/store": ["@dyffr/contracts"],
  "@dyffr/store-redis": ["@dyffr/contracts", "@dyffr/store"],
  "@dyffr/store-s3": ["@dyffr/contracts", "@dyffr/store"],
  "@dyffr/wal": ["@dyffr/contracts"],
  "@dyffr/gate": ["@dyffr/contracts", "@dyffr/store"],
  "@dyffr/cli": ["@dyffr/contracts"],
  "@dyffr/mcp": ["@dyffr/contracts"],
  "@dyffr/sdk": ["@dyffr/codec", "@dyffr/contracts", "@dyffr/gate", "@dyffr/merkle", "@dyffr/store", "@dyffr/wal"],
  "examples/shop": ["@dyffr/contracts", "@dyffr/sdk", "@dyffr/cli", "@dyffr/mcp"],
  "examples/stateful-sqlite": ["@dyffr/contracts", "@dyffr/codec", "@dyffr/viewsig", "@dyffr/cli", "@dyffr/mcp"],
};

export function isProductSrc(relPath: string): boolean {
  const [group, , dir] = relPath.split("/");
  return !isTestPath(relPath) && (group === "packages" || group === "examples") && dir === "src";
}

export function isTestPath(relPath: string): boolean {
  return relPath.endsWith(".test.ts") || relPath.endsWith(".spec.ts");
}

export function lineColAt(content: string, offset: number): { line: number; col: number } {
  let line = 1;
  let lastNl = -1;
  const limit = Math.min(offset, content.length);
  for (let i = 0; i < limit; i++) {
    if (content.charCodeAt(i) === 10) {
      line++;
      lastNl = i;
    }
  }
  return { line, col: limit - lastNl };
}

export function addNodeIssue(sf: ts.SourceFile, relPath: string, node: ts.Node, rule: string, message: string, issues: GateIssue[]): void {
  const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  issues.push({ file: relPath, line: pos.line + 1, col: pos.character + 1, rule, message });
}


--- scripts/shared.ts ---

import { resolve } from "node:path";
import ts from "typescript";

export function loadBaseTsConfig(rootDir: string): ts.ParsedCommandLine {
  const configSf = ts.readJsonConfigFile(resolve(rootDir, "tsconfig.base.json"), ts.sys.readFile);
  return ts.parseJsonSourceFileConfigFileContent(configSf, ts.sys, rootDir);
}


--- scripts/test-invariants.ts ---

import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function deepFreeze<T extends object>(value: T): T {
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const child = value[key];
    if (typeof child === "object" && child !== null) deepFreeze(child);
  }
  Object.freeze(value);
  return value;
}

export async function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "dyffr-test-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function assertIdempotent<TIn extends object, TOut>(fn: (input: TIn) => TOut | Promise<TOut>, input: TIn): Promise<TOut> {
  const frozen = deepFreeze(input);
  const first = await fn(frozen);
  expect(await fn(frozen)).toStrictEqual(first);
  const [c1, c2] = await Promise.all([fn(frozen), fn(frozen)]);
  expect(c1).toStrictEqual(first);
  expect(c2).toStrictEqual(first);
  return first;
}

export function assertRoundTrip<T extends object, TWire>(encode: (v: T) => TWire, decode: (w: TWire) => T, value: T): void {
  const frozen = deepFreeze(value);
  expect(decode(encode(frozen))).toStrictEqual(frozen);
}


--- scripts/test-preload.ts ---

import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";

process.env.TZ = "UTC";
const baseCwd = process.cwd();
const snapEnv = (): string =>
  Object.keys(process.env)
    .toSorted()
    .map((k) => `${k}=${process.env[k] ?? ""}`)
    .join("\0");
const baseEnv = snapEnv();

process.on("uncaughtException", (error: Error, origin: NodeJS.UncaughtExceptionOrigin): void => {
  console.error(`[fatal:${origin}]`, error);
  process.exit(1);
});

process.on("exit", (code: number): void => {
  if (code !== 0) return;
  if (process.cwd() !== baseCwd) {
    console.error(`test-residual: cwd mutated from ${baseCwd} to ${process.cwd()}`);
    process.exitCode = 1;
  }
  if (snapEnv() !== baseEnv) {
    console.error("test-residual: process.env leaked across test run");
    process.exitCode = 1;
  }
  const leaked = readdirSync(tmpdir()).filter((name) => name.startsWith("dyffr-test-"));
  if (leaked.length > 0) {
    console.error(`test-residual: leaked temp dirs: ${leaked.join(", ")}`);
    process.exitCode = 1;
  }
});


--- tsconfig.base.json ---

{
  "compilerOptions": {
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "customConditions": ["bun"],
    "esModuleInterop": true,
    "declaration": true,
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "isolatedDeclarations": true,
    "noPropertyAccessFromIndexSignature": true,
    "verbatimModuleSyntax": true,
    "noImplicitReturns": true,
    "noFallthroughCasesInSwitch": true,
    "noImplicitOverride": true,
    "allowUnreachableCode": false,
    "allowUnusedLabels": false,
    "skipLibCheck": true,
    "types": ["bun"]
  },
  "include": ["packages/**/*.ts", "examples/**/*.ts", "scripts/**/*.ts"],
  "exclude": ["node_modules", "dist", "**/dist", "coverage"]
}
