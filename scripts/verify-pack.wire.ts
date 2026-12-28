import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ALLOWED_WORKSPACE_DEPS, PACKAGE_TIER_RANK } from "./gate/types.core.js";
import { packPackage } from "./pack-packages.wire.js";
import { IS_WINDOWS, binCommand, tarFileCommand } from "./shared.wire.js";
import {
  checkBinImportFootgun,
  checkInstalledSeedVerify,
  checkNpmPackManifests,
  checkPackedManifest,
  fail,
  normalizeTarEntryPath,
  parseTarListing,
  run,
  tarballTargetPath,
  tarballText,
} from "./verify-pack-checks.wire.js";

const rootDir = resolve(import.meta.dir, "..");
const packagesRoot = join(rootDir, "packages");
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

type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

interface PkgJson {
  readonly name: string;
  readonly version: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly scripts?: Readonly<Record<string, string>>;
  readonly exports?: JsonValue;
  readonly bin?: Readonly<Record<string, string>>;
}

function collectStrings(value: JsonValue | undefined, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
}

function packageDirs(): string[] {
  return readdirSync(packagesRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(packagesRoot, e.name, "package.json")))
    .map((e) => e.name)
    .sort();
}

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

function checkBareImports(pkg: string, tgz: string, files: readonly string[], deps: ReadonlySet<string>): void {
  for (const file of files) {
    if (!file.endsWith(".js") || !file.includes("/dist/")) continue;
    const text = tarballText(tgz, file);
    for (const match of text.matchAll(
      /(?:^|\n)\s*(?:import|export)[^\n]*?from\s*"([A-Za-z0-9@][A-Za-z0-9@._/-]*)"|(?:^|\n)\s*import\s*"([A-Za-z0-9@][A-Za-z0-9@._/-]*)"|import\s*\(\s*"([A-Za-z0-9@][A-Za-z0-9@._/-]*)"\s*\)/g,
    )) {
      const spec = match[1] ?? match[2] ?? match[3] ?? "";
      if (isRelativeOrBuiltinSpec(spec)) continue;
      const root = specRoot(spec);
      if (!BUILTINS.has(spec) && !BUILTINS.has(root) && !deps.has(root)) fail(`${pkg} dist imports undeclared ${spec} in ${file}`);
    }
  }
}

function packAll(destDir: string): Map<string, string> {
  const tarballs = new Map<string, string>();
  for (const pkg of packageDirs()) {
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
    const mode = line.slice(0, 10);
    const path = normalizeTarEntryPath(line.trimEnd().split(/\s+/).at(-1) ?? "");
    const expected = mode.startsWith("d") ? "drwxr-xr-x" : expectedTarMode(path);
    if (!IS_WINDOWS && mode !== expected) fail(`${pkg} tarball ${path} mode ${mode} != ${expected}`);
    if (IS_WINDOWS && mode[0] !== expected[0]) fail(`${pkg} tarball ${path} type ${mode} != ${expected}`);
  }
}

function fileDep(tgz: string): string {
  return pathToFileURL(tgz).href;
}

function installedBin(dir: string, name: string): string[] {
  const cmd = binCommand(join(dir, "node_modules", ".bin"), name);
  if (!existsSync(cmd.at(-1) ?? "")) fail(`installed ${name} bin missing`);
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
  collectStrings(pkgJson.exports, targets);
  collectStrings(pkgJson.bin, targets);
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
  const imported = run(["bun", "run", "import-all.mjs"], dir);
  if (imported.code !== 0) fail(`bun import installed: ${imported.out}`);
  writeFileSync(
    join(dir, "import-node.mjs"),
    `import "@capcli/protocol";\nimport "@capcli/sdk";\nimport "@capcli/wire";\nimport "@capcli/ext-sdk";\nconsole.log("node protocol+sdk+wire+ext-sdk ok");\n`,
  );
  const nodeImported = run(["node", "import-node.mjs"], dir);
  if (nodeImported.code !== 0) fail(`node import protocol/sdk/wire/ext-sdk: ${nodeImported.out}`);
}

function smokeInstall(tarballs: ReadonlyMap<string, string>): void {
  const dir = mkdtempSync(join(tmpdir(), "capcli-pack-smoke-"));
  const deps: Record<string, string> = {};
  for (const [pkg, tgz] of tarballs) deps[`@capcli/${pkg}`] = fileDep(tgz);
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "pack-smoke", private: true, type: "module", dependencies: deps, overrides: deps, resolutions: deps }, null, 2)}\n`,
  );
  const install = run(["bun", "install"], dir);
  if (install.code !== 0) fail(`smoke install: ${install.out}`);
  checkInstalledImports(dir, tarballs);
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
  rmSync(dir, { recursive: true, force: true });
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
  const dir = mkdtempSync(join(tmpdir(), `capcli-${name}-smoke-`));
  const deps: Record<string, string> = {};
  for (const pkg of pkgs) {
    const tgz = tarballs.get(pkg);
    if (tgz !== undefined) deps[`@capcli/${pkg}`] = fileDep(tgz);
  }
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: `${name}-smoke`, private: true, type: "module", dependencies: deps, overrides: deps, resolutions: deps }, null, 2)}\n`,
  );
  const install = run(["bun", "install"], dir);
  if (install.code !== 0) fail(`${name} smoke install: ${install.out}`);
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
  rmSync(dir, { recursive: true, force: true });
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
  rmSync(dir, { recursive: true, force: true });
}

function main(): void {
  const build = run(["bun", "run", "scripts/build-packages.wire.ts"], rootDir);
  if (build.code !== 0) fail(`build before pack: ${build.out}`);
  const destDir = mkdtempSync(join(tmpdir(), "capcli-pack-"));
  mkdirSync(destDir, { recursive: true });
  checkNpmPackManifests(destDir);
  const tarballs = packAll(destDir);
  for (const [pkg, tgz] of tarballs) checkTarball(pkg, tgz);
  smokeInstall(tarballs);
  rmSync(destDir, { recursive: true, force: true });
  console.log(`verify-pack: ok (${tarballs.size} packages packed, installed outside monorepo, imported, bin run)`);
}

main();
