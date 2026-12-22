import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import ts from "typescript";
import { loadBaseTsConfig } from "./shared.js";

const BUILD_ORDER: readonly string[] = ["protocol", "contracts", "sdk", "client", "engine", "governance", "surface", "cli"];

const EXTRA_ENTRYPOINTS: Readonly<Record<string, readonly string[]>> = {
  sdk: ["worker.wire.ts"],
  cli: ["bin.wire.ts"],
  client: ["bin.wire.ts"],
};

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

function emitSurfaceAssets(rootDir: string): void {
  const packagesRoot = resolve(rootDir, "packages");
  for (const pkg of ["protocol", "sdk", "contracts"]) {
    const srcDir = join(packagesRoot, pkg, "src");
    const assetsDir = join(packagesRoot, "surface", "assets", pkg);
    if (existsSync(srcDir)) {
      rmSync(assetsDir, { recursive: true, force: true });
      copyDir(srcDir, assetsDir);
    }
  }
}

function emitGovernanceAssets(rootDir: string): void {
  const packagesRoot = resolve(rootDir, "packages");
  const tsLibDir = join(rootDir, "node_modules", "typescript", "lib");
  const tsLibAssets = join(packagesRoot, "governance", "assets", "ts-lib");
  rmSync(tsLibAssets, { recursive: true, force: true });
  mkdirSync(tsLibAssets, { recursive: true });
  const files: Record<string, string> = {};
  for (const entry of readdirSync(tsLibDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^lib.*\.d\.ts$/.test(entry.name)) continue;
    copyFileSync(join(tsLibDir, entry.name), join(tsLibAssets, entry.name));
    files[entry.name] = createHash("sha256")
      .update(readFileSync(join(tsLibDir, entry.name)))
      .digest("hex");
  }
  writeFileSync(join(tsLibAssets, "manifest.json"), `${JSON.stringify({ version: ts.version, files }, null, 2)}\n`);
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

function discoverPackageDirs(packagesRoot: string, only: readonly string[]): string[] {
  if (!existsSync(packagesRoot)) {
    return [];
  }
  const entries = readdirSync(packagesRoot, { withFileTypes: true });
  const existing = new Set<string>();
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (only.length > 0 && !only.includes(entry.name)) continue;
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
  const pkgName = basename(pkgDir);
  const srcDir = join(pkgDir, "src");
  const distDir = join(pkgDir, "dist");
  const entrypoints = [join(srcDir, "index.ts"), ...(EXTRA_ENTRYPOINTS[pkgName] ?? []).map((name) => join(srcDir, name))];

  rmSync(distDir, { recursive: true, force: true });

  const bundle = await Bun.build({
    entrypoints,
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

  if (pkgName === "cli" || pkgName === "client")
    chmodSync(join(distDir, pkgName === "cli" || pkgName === "client" ? "bin.wire.js" : "index.js"), 0o755);
  if (pkgName === "surface") emitSurfaceAssets(rootDir);
  if (pkgName === "governance") emitGovernanceAssets(rootDir);
  return true;
}

async function main(): Promise<number> {
  const rootDir = resolve(import.meta.dir, "..");
  const packagesRoot = resolve(rootDir, "packages");
  const only = process.argv.slice(2);
  const pkgDirs = discoverPackageDirs(packagesRoot, only);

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

  console.log(`build-packages: built ${pkgDirs.length} package(s) and emitted embedded assets`);
  return 0;
}

process.exit(await main());
