import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { ALLOWED_WORKSPACE_DEPS, PACKAGE_TIER_RANK } from "./gate/types.core.js";
import { packPackage } from "./pack-packages.wire.js";
import {
  IS_WINDOWS,
  ROOT_DIR,
  binCommand,
  collectManifestStrings,
  listPackageNames,
  makeTempDir,
  nodeCommand,
  npmCommand,
  removeTree,
  tarFileCommand,
} from "./shared.wire.js";
import {
  type PackedManifest,
  checkBinImportFootgun,
  checkInstalledSeedVerify,
  checkNpmPackManifests,
  checkPackedManifest,
  checkPlatformLogic,
  fail,
  parseTarListing,
  parseTarVerboseLine,
  run,
  setStep,
  tarballTargetPath,
  tarballText,
} from "./verify-pack-checks.wire.js";

const rootDir = ROOT_DIR;
const BUILTINS: ReadonlySet<string> = new Set([
  "assert",
  "buffer",
  "child_process",
  "crypto",
  "dns",
  "dns/promises",
  "events",
  "fs",
  "fs/promises",
  "http",
  "https",
  "module",
  "net",
  "os",
  "path",
  "process",
  "stream",
  "timers",
  "timers/promises",
  "tls",
  "url",
  "util",
  "worker_threads",
  "zlib",
]);

type PkgJson = PackedManifest & { readonly name: string; readonly version: string; readonly bin?: Readonly<Record<string, string>> };

function tarballFiles(tgz: string): string[] {
  const tar = tarFileCommand(tgz, "-tzf");
  const { code, out } = run(tar.cmd, tar.cwd);
  if (code !== 0) fail(`tar list ${tgz}: ${out}`);
  return parseTarListing(out);
}

function specRoot(spec: string): string {
  return spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : (spec.split("/")[0] ?? spec);
}

function isRelativeOrBuiltinSpec(spec: string): boolean {
  return spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("bun:") || spec.startsWith("node:");
}

function bareSpecifiersOf(text: string, file: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
  const specs: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      specs.push(node.moduleSpecifier.text);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg !== undefined && ts.isStringLiteral(arg)) specs.push(arg.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal))
      specs.push(node.argument.literal.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

function checkBareImports(pkg: string, tgz: string, files: readonly string[], deps: ReadonlySet<string>): void {
  for (const file of files) {
    if (!file.endsWith(".js") || !file.includes("/dist/")) continue;
    for (const spec of bareSpecifiersOf(tarballText(tgz, file), file)) {
      if (isRelativeOrBuiltinSpec(spec)) continue;
      const root = specRoot(spec);
      if (!BUILTINS.has(spec) && !BUILTINS.has(root) && !deps.has(root)) fail(`${pkg} dist imports undeclared ${spec} in ${file}`);
    }
  }
}

function packAll(destDir: string): Map<string, string> {
  const tarballs = new Map<string, string>();
  for (const pkg of listPackageNames(rootDir)) {
    setStep(`pack:${pkg}`);
    try {
      tarballs.set(pkg, packPackage(rootDir, pkg, destDir));
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }
  return tarballs;
}

function expectedTarMode(path: string): string {
  if (path.endsWith("/")) return "drwxr-xr-x";
  const bin = ["/dist/bin.wire.js", "/src/bin.wire.ts", "/dist/remote-bin.wire.js", "/src/remote-bin.wire.ts"];
  return bin.some((suffix) => path.endsWith(suffix)) ? "-rwxr-xr-x" : "-rw-r--r--";
}

function checkTarballModes(pkg: string, tgz: string): void {
  const tar = tarFileCommand(tgz, "-tvzf");
  const { code, out } = run(tar.cmd, tar.cwd);
  if (code !== 0) fail(`tar modes ${tgz}: ${out}`);
  for (const line of out.split("\n").filter((l) => l.length > 0)) {
    const { mode, path } = parseTarVerboseLine(line);
    const expected = mode.startsWith("d") ? "drwxr-xr-x" : expectedTarMode(path);
    if (!IS_WINDOWS && mode !== expected) fail(`${pkg} tarball ${path} mode ${mode} != ${expected}`);
    if (IS_WINDOWS && mode[0] !== expected[0]) fail(`${pkg} tarball ${path} type ${mode} != ${expected}`);
  }
}

function fileDep(tgz: string): string {
  return pathToFileURL(tgz).href;
}

function installedBin(dir: string, name: string): string[] {
  const binDir = join(dir, "node_modules", ".bin");
  const cmd = binCommand(binDir, name);
  const target = (cmd.at(-1) ?? "").replace(/^"|"$/g, "");
  if (!existsSync(target)) {
    const listing = existsSync(binDir) ? readdirSync(binDir).join(", ") : "<no .bin dir>";
    fail(`installed ${name} bin missing at ${target}; .bin contains [${listing}]`);
  }
  return cmd;
}

function checkManifestDag(pkgJson: PkgJson): void {
  const allowed = ALLOWED_WORKSPACE_DEPS[pkgJson.name];
  const fromRank = PACKAGE_TIER_RANK[pkgJson.name];
  for (const dep of Object.keys(pkgJson.dependencies ?? {})) {
    if (!dep.startsWith("@capcli/") && !dep.startsWith("@dyffr/")) continue;
    if (allowed !== undefined && !allowed.includes(dep)) fail(`${pkgJson.name} packed dep ${dep} violates ALLOWED_WORKSPACE_DEPS`);
    const toRank = PACKAGE_TIER_RANK[dep];
    if (fromRank !== undefined && toRank !== undefined && fromRank < toRank) fail(`${pkgJson.name} packed dep ${dep} inverts tier DAG`);
  }
}

function checkTarball(pkg: string, tgz: string): PkgJson {
  const files = tarballFiles(tgz);
  const fileSet = new Set(files);
  const pkgJson: PkgJson = JSON.parse(tarballText(tgz, "package/package.json"));
  const targets: string[] = [];
  collectManifestStrings(pkgJson.exports, targets);
  collectManifestStrings(pkgJson.bin, targets);
  for (const target of targets) {
    const path = tarballTargetPath(target);
    if (!fileSet.has(path)) fail(`${pkg} exports/bin target ${target} missing from tarball`);
  }
  checkPackedManifest(pkg, pkgJson);
  checkManifestDag(pkgJson);
  checkTarballModes(pkg, tgz);
  checkBareImports(pkg, tgz, files, new Set(Object.keys(pkgJson.dependencies ?? {})));
  return pkgJson;
}

function checkInstalledImports(dir: string, tarballs: ReadonlyMap<string, string>): void {
  const importScript = [...tarballs.keys()]
    .map((p) => `@capcli/${p}`)
    .map(
      (n) =>
        `const m_${n.replace(/[^a-z]/g, "_")} = await import("${n}"); console.log("${n}", Object.keys(m_${n.replace(/[^a-z]/g, "_")}).length);`,
    )
    .join("\n");
  writeFileSync(join(dir, "import-all.mjs"), `${importScript}\n`);
  const imported = run([process.execPath, "run", "import-all.mjs"], dir);
  if (imported.code !== 0) fail(`bun import installed: ${imported.out}`);
  writeFileSync(
    join(dir, "import-node.mjs"),
    `import "@capcli/protocol";\nimport "@capcli/sdk";\nimport "@capcli/wire";\nimport "@capcli/ext-sdk";\nconsole.log("node protocol+sdk+wire+ext-sdk ok");\n`,
  );
  const nodeImported = run([...nodeCommand(), "import-node.mjs"], dir);
  if (nodeImported.code !== 0) fail(`node import protocol/sdk/wire/ext-sdk: ${nodeImported.out}`);
}

function writeSmokeManifest(dir: string, name: string, deps: Readonly<Record<string, string>>): void {
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name, private: true, type: "module", dependencies: deps, overrides: deps, resolutions: deps }, null, 2)}\n`,
  );
}

function installSmokeDeps(dir: string, label: string, deps: Readonly<Record<string, string>>): void {
  setStep(`smoke-install:${label}`);
  writeSmokeManifest(dir, label, deps);
  const install = run([process.execPath, "install"], dir);
  if (install.code !== 0) fail(`${label} install: ${install.out}`);
}

function smokeInstall(tarballs: ReadonlyMap<string, string>): void {
  const dir = makeTempDir("capcli-pack-smoke-");
  const deps: Record<string, string> = {};
  for (const [pkg, tgz] of tarballs) deps[`@capcli/${pkg}`] = fileDep(tgz);
  installSmokeDeps(dir, "pack-smoke", deps);
  setStep("smoke:imports");
  checkInstalledImports(dir, tarballs);
  setStep("smoke:bin");
  const bin = installedBin(dir, "capcli");
  const version = run([...bin, "--version"], dir);
  if (version.code !== 0 || !version.out.includes("capcli")) fail(`installed bin --version: ${version.out}`);
  const help = run([...bin, "--help"], dir);
  if (help.code !== 0 || !help.out.includes("Usage: capcli")) fail(`installed bin --help: ${help.out}`);
  const remoteBin = installedBin(dir, "capcli-remote");
  checkRemoteHelp(dir, remoteBin);
  checkInstalledSeedVerify(dir, bin);
  checkBinImportFootgun(dir);
  if (tarballs.has("engine")) checkEngineGraph(tarballs);
  if (tarballs.has("client")) checkClientGraph(tarballs);
  removeTree(dir);
}

function checkRemoteHelp(dir: string, bin: readonly string[]): void {
  const help = run([...bin, "--help"], dir);
  if (help.code !== 0) fail(`capcli-remote --help: ${help.out}`);
  if (!help.out.includes("Usage: capcli-remote")) fail(`capcli-remote --help missing remote usage: ${help.out}`);
  if (/^ {2}(init|up)\s/m.test(help.out)) fail(`capcli-remote --help lists init/up: ${help.out}`);
  if (!help.out.includes("init and up are unavailable in capcli-remote"))
    fail(`capcli-remote --help missing unavailable note: ${help.out}`);
  const initHelp = run([...bin, "help", "init"], dir);
  if (initHelp.code !== 0 || !initHelp.out.includes("unavailable")) fail(`capcli-remote help init: ${initHelp.out}`);
}

function installGraphSmoke(name: string, tarballs: ReadonlyMap<string, string>, pkgs: readonly string[]): string {
  const dir = makeTempDir(`capcli-${name}-smoke-`);
  const deps: Record<string, string> = {};
  for (const pkg of pkgs) {
    const tgz = tarballs.get(pkg);
    if (tgz !== undefined) deps[`@capcli/${pkg}`] = fileDep(tgz);
  }
  installSmokeDeps(dir, `${name}-smoke`, deps);
  return dir;
}

function checkEngineGraph(tarballs: ReadonlyMap<string, string>): void {
  const dir = installGraphSmoke("engine", tarballs, ["protocol", "sdk", "runtime", "engine"]);
  const installed = readdirSync(join(dir, "node_modules", "@capcli"));
  for (const banned of ["client", "governance", "surface", "cli"]) {
    if (installed.includes(banned)) fail(`engine install graph contains @capcli/${banned}`);
  }
  if (existsSync(join(dir, "node_modules", "@dyffr")) && readdirSync(join(dir, "node_modules", "@dyffr")).length > 0)
    fail("engine install graph contains @dyffr/*");
  removeTree(dir);
}

function checkClientGraph(tarballs: ReadonlyMap<string, string>): void {
  const dir = installGraphSmoke("client", tarballs, ["protocol", "runtime", "client"]);
  const installed = readdirSync(join(dir, "node_modules", "@capcli"));
  for (const banned of ["engine", "governance", "surface", "cli"]) {
    if (installed.includes(banned)) fail(`client install graph contains @capcli/${banned}`);
  }
  for (const banned of ["cli", "mcp"]) {
    if (existsSync(join(dir, "node_modules", "@dyffr", banned))) fail(`client install graph contains @dyffr/${banned}`);
  }
  if (existsSync(join(dir, "node_modules", "typescript"))) fail("client install graph contains typescript");
  removeTree(dir);
}

function expectedPrepack(pkg: string): string {
  return `bun run ../../scripts/build-packages.wire.ts ${pkg}`;
}

function checkPrepackScripts(): void {
  for (const pkg of listPackageNames(rootDir)) {
    setStep(`prepack-orphan:${pkg}`);
    const manifestText = readFileSync(join(rootDir, "packages", pkg, "package.json"), "utf8");
    const manifest: { scripts?: Record<string, string> } = JSON.parse(manifestText);
    const prepack = manifest.scripts?.["prepack"];
    if (prepack !== expectedPrepack(pkg))
      fail(`${pkg} prepack must be exactly "${expectedPrepack(pkg)}" (quote-free, shell-portable), got ${JSON.stringify(prepack)}`);
    const staging = makeTempDir(`capcli-prepack-${pkg}-`);
    writeFileSync(join(staging, "package.json"), manifestText);
    const orphan = run([process.execPath, "run", "prepack"], staging);
    removeTree(staging);
    if (orphan.code === 0) fail(`${pkg} prepack exits 0 silently when build script is missing (staging ${staging}): ${orphan.out}`);
    if (!orphan.out.includes("build-packages.wire.ts"))
      fail(`${pkg} prepack orphan failure does not name the missing build script (staging ${staging}): ${orphan.out}`);
  }
  const wireDir = join(rootDir, "packages", "wire");
  const wireDistEntry = join(wireDir, "dist", "index.js");
  setStep("prepack:bun-run-wire");
  removeTree(join(wireDir, "dist"));
  const wirePrepack = run([process.execPath, "run", "prepack"], wireDir);
  if (wirePrepack.code !== 0) fail(`wire prepack via bun run in monorepo: ${wirePrepack.out}`);
  if (!existsSync(wireDistEntry)) fail(`wire prepack via bun run did not rebuild ${wireDistEntry}: ${wirePrepack.out}`);
  setStep("prepack:npm-pack-wire");
  removeTree(join(wireDir, "dist"));
  const destDir = makeTempDir("capcli-npm-prepack-");
  const npmPack = run([...npmCommand(), "pack", "--pack-destination", destDir], wireDir);
  if (npmPack.code !== 0) fail(`npm pack wire with real prepack (npm command ${npmCommand().join(" ")}): ${npmPack.out}`);
  if (!existsSync(wireDistEntry)) fail(`npm pack wire prepack did not rebuild ${wireDistEntry}: ${npmPack.out}`);
  const tgz = readdirSync(destDir).find((f) => f.startsWith("capcli-wire-") && f.endsWith(".tgz"));
  if (tgz === undefined) fail(`npm pack wire produced no tarball in ${destDir}: ${npmPack.out}`);
  removeTree(destDir);
}

function main(): void {
  try {
    setStep("platform-selftest");
    checkPlatformLogic();
    setStep("prepack");
    checkPrepackScripts();
    setStep("build-before-pack");
    const build = run([process.execPath, "run", "scripts/build-packages.wire.ts"], rootDir);
    if (build.code !== 0) fail(`build before pack: ${build.out}`);
    const destDir = makeTempDir("capcli-pack-");
    mkdirSync(destDir, { recursive: true });
    checkNpmPackManifests(destDir);
    setStep("pack-all");
    const tarballs = packAll(destDir);
    for (const [pkg, tgz] of tarballs) {
      setStep(`tarball:${pkg}`);
      checkTarball(pkg, tgz);
    }
    setStep("smoke-install");
    smokeInstall(tarballs);
    removeTree(destDir);
    console.log(`verify-pack: ok (${tarballs.size} packages packed, installed outside monorepo, imported, bin run)`);
  } catch (error) {
    fail(`uncaught: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  }
}

main();
