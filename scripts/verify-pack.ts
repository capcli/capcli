import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
  readonly exports?: JsonValue;
  readonly bin?: Readonly<Record<string, string>>;
}

function fail(message: string): never {
  console.error(`verify-pack: FAIL ${message}`);
  process.exit(1);
}

function run(cmd: readonly string[], cwd: string): { readonly code: number; readonly out: string } {
  const proc = Bun.spawnSync([...cmd], { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, out: `${proc.stdout.toString()}${proc.stderr.toString()}` };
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

function tarballText(tgz: string, path: string): string {
  const { code, out } = run(["tar", "-xzOf", tgz, path], rootDir);
  if (code !== 0) fail(`tar read ${path} in ${tgz}: ${out}`);
  return out;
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
    const { code, out } = run(["bun", "pm", "pack", "--destination", destDir], join(packagesRoot, pkg));
    if (code !== 0) fail(`pack ${pkg}: ${out}`);
    const tgz = readdirSync(destDir).find((f) => f.startsWith(`capcli-${pkg}-`) && f.endsWith(".tgz"));
    if (tgz === undefined) fail(`pack ${pkg}: no tarball produced`);
    tarballs.set(pkg, join(destDir, tgz));
  }
  return tarballs;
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
  for (const [dep, range] of Object.entries(pkgJson.dependencies ?? {})) {
    if (range.includes("workspace:")) fail(`${pkg} packed dependency ${dep} still ${range}`);
  }
  checkBareImports(pkg, tgz, files, new Set(Object.keys(pkgJson.dependencies ?? {})));
  console.log(`verify-pack: ${pkgJson.name}@${pkgJson.version} tarball ok (${files.length} files)`);
  return pkgJson;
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
  const names = [...tarballs.keys()].map((p) => `@capcli/${p}`);
  const importScript = names
    .map(
      (n) =>
        `const m_${n.replace(/[^a-z]/g, "_")} = await import("${n}"); console.log("${n}", Object.keys(m_${n.replace(/[^a-z]/g, "_")}).length);`,
    )
    .join("\n");
  writeFileSync(join(dir, "import-all.mjs"), `${importScript}\n`);
  const imported = run(["bun", "run", "import-all.mjs"], dir);
  if (imported.code !== 0) fail(`bun import installed: ${imported.out}`);
  console.log(imported.out.trim());
  writeFileSync(
    join(dir, "import-node.mjs"),
    `import "@capcli/protocol";\nimport "@capcli/contracts";\nconsole.log("node protocol+contracts ok");\n`,
  );
  const nodeImported = run(["node", "import-node.mjs"], dir);
  if (nodeImported.code !== 0) fail(`node import protocol/contracts: ${nodeImported.out}`);
  console.log(nodeImported.out.trim());
  const bin = join(dir, "node_modules", ".bin", "capcli");
  if (!existsSync(bin)) fail("installed capcli bin missing");
  const version = run([bin, "--version"], dir);
  if (version.code !== 0 || !version.out.includes("capcli")) fail(`installed bin --version: ${version.out}`);
  console.log(`verify-pack: installed bin --version -> ${version.out.trim()}`);
  const help = run([bin, "--help"], dir);
  if (help.code !== 0 || !help.out.includes("Usage: capcli")) fail(`installed bin --help: ${help.out}`);
  console.log("verify-pack: installed bin --help ok");
  if (tarballs.has("client")) checkClientGraph(tarballs);
  rmSync(dir, { recursive: true, force: true });
}

function checkClientGraph(tarballs: ReadonlyMap<string, string>): void {
  const dir = mkdtempSync(join(tmpdir(), "capcli-client-smoke-"));
  const deps: Record<string, string> = {};
  for (const pkg of ["protocol", "client"]) {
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
  for (const banned of ["engine", "governance", "surface"]) {
    if (installed.includes(banned)) fail(`client install graph contains @capcli/${banned}`);
  }
  if (existsSync(join(dir, "node_modules", "typescript"))) fail("client install graph contains typescript");
  const bin = join(dir, "node_modules", ".bin", "capcli-remote");
  if (!existsSync(bin)) fail("installed capcli-remote bin missing");
  const help = run([bin, "--help"], dir);
  if (help.code !== 0) fail(`capcli-remote --help: ${help.out}`);
  console.log(`verify-pack: client graph ok (installed @capcli: ${installed.join(", ")}; no engine/governance/surface/typescript)`);
  rmSync(dir, { recursive: true, force: true });
}

function main(): void {
  const destDir = mkdtempSync(join(tmpdir(), "capcli-pack-"));
  mkdirSync(destDir, { recursive: true });
  const tarballs = packAll(destDir);
  for (const [pkg, tgz] of tarballs) checkTarball(pkg, tgz);
  smokeInstall(tarballs);
  rmSync(destDir, { recursive: true, force: true });
  console.log(`verify-pack: ok (${tarballs.size} packages packed, installed outside monorepo, imported, bin run)`);
}

main();
