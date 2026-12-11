import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import ts from "typescript";
import { loadBaseTsConfig } from "./shared";

const BUILD_ORDER: readonly string[] = ["protocol", "codec", "merkle", "viewsig", "dyffr-cli", "mcp", "sdk", "engine", "governance", "cli"];

const TS_LIB_FILE_RE: RegExp = /^lib\.(?:es|decorators).*\.d\.ts$/;

function copyDir(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
      continue;
    }
    if (entry.isFile()) copyFileSync(srcPath, destPath);
  }
}

function emitEmbeddedAssets(rootDir: string): void {
  const packagesRoot = resolve(rootDir, "packages");
  for (const pkg of ["protocol", "sdk"]) {
    const srcDir = join(packagesRoot, pkg, "src");
    const assetsDir = join(packagesRoot, "cli", "assets", pkg);
    if (existsSync(srcDir)) {
      rmSync(assetsDir, { recursive: true, force: true });
      copyDir(srcDir, assetsDir);
    }
  }
  const tsLibDir = join(rootDir, "node_modules", "typescript", "lib");
  const tsLibAssets = join(packagesRoot, "governance", "assets", "ts-lib");
  rmSync(tsLibAssets, { recursive: true, force: true });
  mkdirSync(tsLibAssets, { recursive: true });
  for (const entry of readdirSync(tsLibDir, { withFileTypes: true })) {
    if (entry.isFile() && TS_LIB_FILE_RE.test(entry.name)) copyFileSync(join(tsLibDir, entry.name), join(tsLibAssets, entry.name));
  }
}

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

  emitEmbeddedAssets(rootDir);
  console.log(`build-packages: built ${pkgDirs.length} package(s) and emitted embedded assets`);
  return 0;
}

process.exit(await main());
