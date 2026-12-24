import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ALLOWED_WORKSPACE_DEPS, PACKAGE_TIER_RANK } from "./gate/types.js";
import { packPackage } from "./pack-packages.js";
import {
  checkBinImportFootgun,
  checkInstalledSeedVerify,
  checkNpmPackManifests,
  checkPackedManifest,
  fail,
  run,
  tarballText,
} from "./verify-pack-checks.js";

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
  const { code, out } = run(["tar", "-tzf", tgz], rootDir);
  if (code !== 0) fail(`tar list ${tgz}: ${out}`);
  return out.split("\n").filter((l) => l.length > 0);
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

function checkTarballModes(pkg: string, tgz: string): void {
  const { code, out } = run(["tar", "-tvzf", tgz], rootDir);
  if (code !== 0) fail(`tar modes ${tgz}: ${out}`);
  for (const line of out.split("\n").filter((l) => l.length > 0)) {
    const mode = line.slice(0, 10);
    const path = line.split(/\s+/).at(-1) ?? "";
    if (mode.startsWith("d")) {
      if (mode !== "drwxr-xr-x") fail(`${pkg} tarball dir ${path} mode ${mode} != drwxr-xr-x`);
    } else if (
      path.endsWith("/dist/bin.wire.js") ||
      path.endsWith("/src/bin.wire.ts") ||
      path.endsWith("/dist/remote-bin.wire.js") ||
      path.endsWith("/src/remote-bin.wire.ts")
    ) {
      if (mode !== "-rwxr-xr-x") fail(`${pkg} tarball bin ${path} mode ${mode} != -rwxr-xr-x`);
    } else if (mode !== "-rw-r--r--") {
      fail(`${pkg} tarball file ${path} mode ${mode} != -rw-r--r--`);
    }
  }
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
    const path = `package/${target.replace(/^\.\//, "")}`;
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
    `import "@capcli/protocol";\nimport "@capcli/contracts";\nconsole.log("node protocol+contracts ok");\n`,
  );
  const nodeImported = run(["node", "import-node.mjs"], dir);
  if (nodeImported.code !== 0) fail(`node import protocol/contracts: ${nodeImported.out}`);
}

function smokeInstall(tarballs: ReadonlyMap<string, string>): void {
  const dir = mkdtempSync(join(tmpdir(), "capcli-pack-smoke-"));
  const deps: Record<string, string> = {};
  for (const [pkg, tgz] of tarballs) deps[`@capcli/${pkg}`] = `file:${tgz}`;
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "pack-smoke", private: true, type: "module", dependencies: deps, overrides: deps, resolutions: deps }, null, 2)}\n`,
  );
  const install = run(["bun", "install"], dir);
  if (install.code !== 0) fail(`smoke install: ${install.out}`);
  checkInstalledImports(dir, tarballs);
  const bin = join(dir, "node_modules", ".bin", "capcli");
  if (!existsSync(bin)) fail("installed capcli bin missing");
  const version = run([bin, "--version"], dir);
  if (version.code !== 0 || !version.out.includes("capcli")) fail(`installed bin --version: ${version.out}`);
  const help = run([bin, "--help"], dir);
  if (help.code !== 0 || !help.out.includes("Usage: capcli")) fail(`installed bin --help: ${help.out}`);
  const remoteBin = join(dir, "node_modules", ".bin", "capcli-remote");
  if (!existsSync(remoteBin)) fail("installed capcli-remote bin missing");
  checkRemoteHelp(dir, remoteBin);
  checkInstalledSeedVerify(dir, bin);
  checkBinImportFootgun(dir);
  if (tarballs.has("engine")) checkEngineGraph(tarballs);
  if (tarballs.has("client")) checkClientGraph(tarballs);
  rmSync(dir, { recursive: true, force: true });
}

function checkRemoteHelp(dir: string, bin: string): void {
  const help = run([bin, "--help"], dir);
  if (help.code !== 0) fail(`capcli-remote --help: ${help.out}`);
  if (!help.out.includes("Usage: capcli-remote")) fail(`capcli-remote --help missing remote usage: ${help.out}`);
  if (/^ {2}(init|up)\s/m.test(help.out)) fail(`capcli-remote --help lists init/up: ${help.out}`);
  if (!help.out.includes("init and up are unavailable in capcli-remote"))
    fail(`capcli-remote --help missing unavailable note: ${help.out}`);
  const initHelp = run([bin, "help", "init"], dir);
  if (initHelp.code !== 0 || !initHelp.out.includes("unavailable")) fail(`capcli-remote help init: ${initHelp.out}`);
}

function checkEngineGraph(tarballs: ReadonlyMap<string, string>): void {
  const dir = mkdtempSync(join(tmpdir(), "capcli-engine-smoke-"));
  const deps: Record<string, string> = {};
  for (const pkg of ["protocol", "contracts", "sdk", "runtime", "engine"]) {
    const tgz = tarballs.get(pkg);
    if (tgz !== undefined) deps[`@capcli/${pkg}`] = `file:${tgz}`;
  }
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "engine-smoke", private: true, type: "module", dependencies: deps, overrides: deps, resolutions: deps }, null, 2)}\n`,
  );
  const install = run(["bun", "install"], dir);
  if (install.code !== 0) fail(`engine smoke install: ${install.out}`);
  const installed = readdirSync(join(dir, "node_modules", "@capcli"));
  for (const banned of ["client", "governance", "surface", "cli"]) {
    if (installed.includes(banned)) fail(`engine install graph contains @capcli/${banned}`);
  }
  if (existsSync(join(dir, "node_modules", "@dyffr")) && readdirSync(join(dir, "node_modules", "@dyffr")).length > 0)
    fail("engine install graph contains @dyffr/*");
  rmSync(dir, { recursive: true, force: true });
}

function checkClientGraph(tarballs: ReadonlyMap<string, string>): void {
  const dir = mkdtempSync(join(tmpdir(), "capcli-client-smoke-"));
  const deps: Record<string, string> = {};
  for (const pkg of ["protocol", "runtime", "client"]) {
    const tgz = tarballs.get(pkg);
    if (tgz !== undefined) deps[`@capcli/${pkg}`] = `file:${tgz}`;
  }
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "client-smoke", private: true, type: "module", dependencies: deps, overrides: deps, resolutions: deps }, null, 2)}\n`,
  );
  const install = run(["bun", "install"], dir);
  if (install.code !== 0) fail(`client smoke install: ${install.out}`);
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
  const build = run(["bun", "run", "scripts/build-packages.ts"], rootDir);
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
