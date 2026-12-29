import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import ts from "typescript";
import { PACKAGE_BUILD_ORDER, ROOT_DIR, loadBaseTsConfig, normalizeModes, walkRelativeFiles } from "./shared.wire.js";

const EXTRA_ENTRYPOINTS: Readonly<Record<string, readonly string[]>> = {
  sdk: ["worker.wire.ts"],
  cli: ["bin.wire.ts", "remote-bin.wire.ts", "channel.wire.ts"],
  client: ["remote-main.wire.ts"],
  "ext-sdk": ["test.ts"],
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

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function writeAnchor(anchorPath: string, exportName: string, manifestText: string): void {
  writeFileSync(anchorPath, `export const ${exportName} = "${sha256Hex(manifestText)}" as const;\n`);
  chmodSync(anchorPath, 0o644);
}

function profileEntrySource(extPath: string): string {
  return `import spec from ${JSON.stringify(extPath)};
import { runExtension } from "@capcli/ext-sdk";
import { createIpcSocketTransport, readEnvVar } from "@capcli/runtime";
const chanSocketPath = readEnvVar("CAPCLI_CHAN_SOCKET");
await runExtension(spec, {
  now: Date.now,
  transport: createIpcSocketTransport({
    kernelSocketPath: readEnvVar("CAPCLI_KERNEL_SOCKET") ?? "",
    ...(chanSocketPath !== undefined && chanSocketPath.length > 0 ? { chanSocketPath } : {}),
    dataDir: readEnvVar("CAPCLI_SERVER_DATA_DIR") ?? "",
    token: readEnvVar("CAPCLI_CHAN_TOKEN"),
  }),
});
`;
}

async function bundleProfileEntry(rootDir: string, extPath: string, entryPath: string): Promise<void> {
  if (existsSync(entryPath))
    throw new Error(`build-packages: hand-maintained profile entry.js forbidden, delete it; entry.js is generated from ${extPath}`);
  const source = profileEntrySource(extPath);
  const bundle = await Bun.build({
    entrypoints: ["capcli-profile-entry"],
    target: "bun",
    format: "esm",
    minify: true,
    plugins: [
      {
        name: "capcli-profile-entry",
        setup(builder) {
          builder.onResolve({ filter: /^capcli-profile-entry$/ }, () => ({ path: "capcli-profile-entry", namespace: "capcli-entry" }));
          builder.onLoad({ filter: /.*/, namespace: "capcli-entry" }, () => ({ contents: source, loader: "ts" }));
          builder.onResolve({ filter: /^@capcli\// }, (args) => ({
            path: join(rootDir, "packages", args.path.slice("@capcli/".length), "src", "index.ts"),
          }));
        },
      },
    ],
  });
  const output = bundle.outputs[0];
  if (!bundle.success || bundle.outputs.length !== 1 || output === undefined)
    throw new Error(`build-packages: profile entry bundle failed ${extPath}`);
  const text = await output.text();
  mkdirSync(join(entryPath, ".."), { recursive: true });
  writeFileSync(entryPath, text.startsWith("// @bun\n") ? text.slice("// @bun\n".length) : text);
}

async function bundleProfileEntries(rootDir: string, profilesSrc: string, assetsRoot: string): Promise<void> {
  const profiles = readdirSync(profilesSrc, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const profile of profiles) {
    const extensionsSrc = join(profilesSrc, profile, "extensions");
    if (!existsSync(extensionsSrc)) continue;
    const extFiles = readdirSync(extensionsSrc, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ext.ts"))
      .map((entry) => entry.name)
      .sort();
    for (const extFile of extFiles) {
      const extensionId = extFile.slice(0, -".ext.ts".length);
      const extPath = join(extensionsSrc, extFile);
      const entryPath = join(assetsRoot, "profiles", profile, "private", "extensions", extensionId, "entry.js");
      await bundleProfileEntry(rootDir, extPath, entryPath);
    }
  }
}

async function emitSurfaceAssets(rootDir: string): Promise<void> {
  const packagesRoot = resolve(rootDir, "packages");
  const assetsRoot = join(packagesRoot, "surface", "assets");
  rmSync(assetsRoot, { recursive: true, force: true });
  for (const pkg of ["protocol", "sdk", "wire", "ext-sdk"]) {
    const srcDir = join(packagesRoot, pkg, "src");
    if (!existsSync(srcDir)) throw new Error(`build-packages: missing ${srcDir} for surface assets`);
    copyDir(srcDir, join(assetsRoot, pkg));
  }
  const sdkGuideSrc = join(packagesRoot, "surface", "assets-src", "sdk");
  if (!existsSync(join(sdkGuideSrc, "GUIDE.md")) || !existsSync(join(sdkGuideSrc, "examples", "minimal.cell.ts")))
    throw new Error("build-packages: missing surface assets-src/sdk GUIDE.md or examples/minimal.cell.ts");
  copyDir(sdkGuideSrc, join(assetsRoot, "sdk"));
  const profilesSrc = join(packagesRoot, "surface", "assets-src", "profiles");
  for (const profile of ["minimal", "knowledge-graph", "observability"]) {
    if (!existsSync(join(profilesSrc, profile, "capcli-template.json")))
      throw new Error(`build-packages: missing surface assets-src/profiles/${profile}/capcli-template.json`);
  }
  copyDir(profilesSrc, join(assetsRoot, "profiles"));
  await bundleProfileEntries(rootDir, profilesSrc, assetsRoot);
  const relFiles = walkRelativeFiles(assetsRoot).sort();
  const files: Record<string, string> = {};
  for (const rel of relFiles) files[rel] = sha256Hex(readFileSync(join(assetsRoot, rel)));
  const manifestText = `${JSON.stringify({ version: 1, files }, null, 2)}\n`;
  writeFileSync(join(assetsRoot, "manifest.json"), manifestText);
  writeAnchor(join(packagesRoot, "surface", "src", "assets-anchor.core.ts"), "SURFACE_ASSETS_MANIFEST_SHA256", manifestText);
}

function emitGovernanceAssets(rootDir: string): void {
  const packagesRoot = resolve(rootDir, "packages");
  const tsLibDir = join(rootDir, "node_modules", "typescript", "lib");
  const tsLibAssets = join(packagesRoot, "governance", "assets", "ts-lib");
  rmSync(tsLibAssets, { recursive: true, force: true });
  mkdirSync(tsLibAssets, { recursive: true });
  const files: Record<string, string> = {};
  const names = readdirSync(tsLibDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^lib.*\.d\.ts$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  for (const name of names) {
    copyFileSync(join(tsLibDir, name), join(tsLibAssets, name));
    files[name] = sha256Hex(readFileSync(join(tsLibDir, name)));
  }
  const manifestText = `${JSON.stringify({ version: ts.version, files }, null, 2)}\n`;
  writeFileSync(join(tsLibAssets, "manifest.json"), manifestText);
  writeAnchor(join(packagesRoot, "governance", "src", "ts-lib-anchor.core.ts"), "TS_LIB_MANIFEST_SHA256", manifestText);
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
  for (const name of PACKAGE_BUILD_ORDER) {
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
  if (pkgName === "surface") await emitSurfaceAssets(rootDir);
  if (pkgName === "governance") emitGovernanceAssets(rootDir);
  const entrypoints = [join(srcDir, "index.ts"), ...(EXTRA_ENTRYPOINTS[pkgName] ?? []).map((name) => join(srcDir, name))];

  rmSync(distDir, { recursive: true, force: true });

  const bundle = await Bun.build({
    entrypoints,
    outdir: distDir,
    root: srcDir,
    target: "bun",
    format: "esm",
    splitting: pkgName === "cli" || pkgName === "client",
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
    removeComments: true,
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

  normalizeModes(distDir);
  normalizeModes(srcDir);
  normalizeModes(join(pkgDir, "assets"));
  chmodSync(join(pkgDir, "package.json"), 0o644);
  return true;
}

async function main(): Promise<number> {
  const rootDir = ROOT_DIR;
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
