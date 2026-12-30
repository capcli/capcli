import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ROOT_DIR,
  binCommand,
  copyTree,
  foldCmdLine,
  listPackageNames,
  makeTempDir,
  nodeCommand,
  npmCommand,
  removeTree,
  runSync,
  sha256Hex,
  spawnable,
  tarFileCommand,
} from "./shared.wire.js";

type PackedJsonValue = string | number | boolean | null | readonly PackedJsonValue[] | { readonly [key: string]: PackedJsonValue };

export interface PackedManifest {
  readonly name?: string;
  readonly version?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly scripts?: Readonly<Record<string, string>>;
  readonly exports?: PackedJsonValue;
}

let currentStep = "boot";

export function setStep(step: string): void {
  currentStep = step;
  console.log(`verify-pack: step ${step}`);
}

export function fail(message: string): never {
  console.error(`verify-pack: FAIL [step ${currentStep}] ${message}`);
  process.exit(1);
}

export function run(
  cmd: readonly string[],
  cwd: string,
  env?: Readonly<Record<string, string>>,
): { readonly code: number; readonly out: string } {
  const childEnv: Record<string, string | undefined> = Object.fromEntries(
    Object.entries({ ...process.env, ...env }).filter(
      ([key]) => env?.[key] !== undefined || (key !== "CAPCLI_ENDPOINT" && key !== "CAPCLI_PERMIT"),
    ),
  );
  const result = runSync(cmd, cwd, childEnv);
  return { code: result.code, out: result.out };
}

function normalizeTarEntryPath(path: string): string {
  return path.replace(/\r$/, "").replaceAll("\\", "/").replace(/^\.\//, "");
}

function tarEntryVariants(path: string): string[] {
  const normalized = normalizeTarEntryPath(path);
  return [...new Set([normalized, normalized.replaceAll("/", "\\"), `./${normalized}`, `.\\${normalized.replaceAll("/", "\\")}`])];
}

export function parseTarVerboseLine(line: string): { readonly mode: string; readonly path: string } {
  const mode = line.slice(0, 10);
  const packageAt = Math.max(line.indexOf("package/"), line.indexOf("package\\"));
  const raw = packageAt >= 0 ? line.slice(packageAt) : (line.trimEnd().split(/\s+/).at(-1) ?? "");
  return { mode, path: normalizeTarEntryPath(raw.split(" -> ")[0]?.trimEnd() ?? "") };
}

export function parseTarListing(out: string): string[] {
  return out
    .split("\n")
    .map(normalizeTarEntryPath)
    .filter((line) => line.length > 0);
}

export function tarballTargetPath(target: string): string {
  return `package/${normalizeTarEntryPath(target).replace(/^\.\//, "")}`;
}

export function tarballText(tgz: string, path: string): string {
  const attempts: string[] = [];
  for (const variant of tarEntryVariants(path)) {
    const tar = tarFileCommand(tgz, "-xzOf", [variant]);
    const { code, out } = run(tar.cmd, tar.cwd);
    if (code === 0) return out;
    attempts.push(`${variant}: exit ${code} ${out.trim()}`);
  }
  return fail(`tar read ${path} in ${tgz} failed for every entry-path variant [${attempts.join(" | ")}]`);
}

function expectEq(label: string, got: unknown, want: unknown): void {
  if (JSON.stringify(got) !== JSON.stringify(want))
    fail(`platform-selftest ${label}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
}

export function checkPlatformLogic(): void {
  const winWhich =
    (table: Readonly<Record<string, string>>) =>
    (name: string): string | null =>
      table[name] ?? null;
  const existsIn =
    (paths: readonly string[]) =>
    (path: string): boolean =>
      paths.includes(path);
  const nodejs = "C:\\Program Files\\nodejs";
  expectEq(
    "npm standard layout",
    npmCommand(
      true,
      winWhich({ "npm.cmd": `${nodejs}\\npm.cmd` }),
      existsIn([`${nodejs}\\node_modules\\npm\\bin\\npm-cli.js`, `${nodejs}\\node.exe`]),
    ),
    [`${nodejs}\\node.exe`, `${nodejs}\\node_modules\\npm\\bin\\npm-cli.js`],
  );
  expectEq(
    "npm cli without sibling node",
    npmCommand(
      true,
      winWhich({ "npm.cmd": "C:\\tools\\npm.cmd", "node.exe": "C:\\node\\node.exe" }),
      existsIn(["C:\\tools\\node_modules\\npm\\bin\\npm-cli.js"]),
    ),
    ["C:\\node\\node.exe", "C:\\tools\\node_modules\\npm\\bin\\npm-cli.js"],
  );
  expectEq("npm shim-only layout", npmCommand(true, winWhich({ "npm.cmd": "C:\\Users\\a b\\Volta\\bin\\npm.cmd" }), existsIn([])), [
    "cmd.exe",
    "/d",
    "/s",
    "/c",
    "C:\\Users\\a b\\Volta\\bin\\npm.cmd",
  ]);
  expectEq(
    "cmd fold spaced shim and arg",
    foldCmdLine(["cmd.exe", "/d", "/s", "/c", "C:\\a b\\npm.cmd", "pack", "--pack-destination", "C:\\Users\\a b\\Temp"]),
    ["cmd.exe", "/d", "/s", "/c", '""C:\\a b\\npm.cmd" pack --pack-destination "C:\\Users\\a b\\Temp""'],
  );
  expectEq("cmd fold metachars", foldCmdLine(["cmd.exe", "/d", "/s", "/c", "npm.cmd", "a&b", "100%"]), [
    "cmd.exe",
    "/d",
    "/s",
    "/c",
    '"npm.cmd "a&b" "100%""',
  ]);
  expectEq("cmd fold leaves exe", foldCmdLine(["C:\\a b\\capcli.exe", "--version"]), ["C:\\a b\\capcli.exe", "--version"]);
  expectEq("npm missing", npmCommand(true, winWhich({}), existsIn([])), ["cmd.exe", "/d", "/s", "/c", "npm.cmd"]);
  expectEq("npm posix", npmCommand(false, winWhich({}), existsIn([])), ["npm"]);
  expectEq("node exe", nodeCommand(true, winWhich({ "node.exe": `${nodejs}\\node.exe` })), [`${nodejs}\\node.exe`]);
  expectEq("node cmd shim", nodeCommand(true, winWhich({ "node.cmd": "C:\\volta\\node.cmd" })), [
    "cmd.exe",
    "/d",
    "/s",
    "/c",
    "C:\\volta\\node.cmd",
  ]);
  expectEq("node missing", nodeCommand(true, winWhich({})), ["node.exe"]);
  expectEq(
    "bin exe preferred",
    binCommand("C:\\app\\node_modules\\.bin", "capcli", true, existsIn(["C:\\app\\node_modules\\.bin\\capcli.exe"])),
    ["C:\\app\\node_modules\\.bin\\capcli.exe"],
  );
  expectEq("bin cmd", binCommand("C:\\a b\\.bin", "capcli", true, existsIn(["C:\\a b\\.bin\\capcli.cmd"])), [
    "cmd.exe",
    "/d",
    "/s",
    "/c",
    "C:\\a b\\.bin\\capcli.cmd",
  ]);
  expectEq("bin posix", binCommand("/app/.bin", "capcli", false, existsIn(["/app/.bin/capcli"])), ["/app/.bin/capcli"]);
  expectEq("spawnable exe untouched", spawnable("C:\\a b\\capcli.exe", true), ["C:\\a b\\capcli.exe"]);
  expectEq("tar win32", tarFileCommand("C:\\Temp\\capcli-wire-1.0.0.tgz", "-tzf", [], true), {
    cmd: ["tar.exe", "-tzf", "capcli-wire-1.0.0.tgz"],
    cwd: "C:\\Temp",
  });
  expectEq("tar posix", tarFileCommand("/tmp/capcli-wire-1.0.0.tgz", "-tzf", [], false), {
    cmd: ["tar", "-tzf", "capcli-wire-1.0.0.tgz"],
    cwd: "/tmp",
  });
  expectEq("normalize backslash dot", normalizeTarEntryPath(".\\package\\dist\\index.js\r"), "package/dist/index.js");
  expectEq("parse listing crlf", parseTarListing("package/a.js\r\n.\\package\\b.js\r\n"), ["package/a.js", "package/b.js"]);
  expectEq("tarball target", tarballTargetPath("./dist\\index.js"), "package/dist/index.js");
  expectEq("entry variants", tarEntryVariants("package/dist/index.js"), [
    "package/dist/index.js",
    "package\\dist\\index.js",
    "./package/dist/index.js",
    ".\\package\\dist\\index.js",
  ]);
  expectEq("verbose gnu", parseTarVerboseLine("-rw-r--r-- 0/0 123 2026-01-01 00:00 package/dist/index.js"), {
    mode: "-rw-r--r--",
    path: "package/dist/index.js",
  });
  expectEq("verbose bsdtar dir", parseTarVerboseLine("drwxr-xr-x  0 user group 0 Jan  1  2026 package\\dist\\"), {
    mode: "drwxr-xr-x",
    path: "package/dist/",
  });
  expectEq("verbose symlink", parseTarVerboseLine("lrwxrwxrwx 0/0 0 2026-01-01 00:00 package/link -> ../target"), {
    mode: "lrwxrwxrwx",
    path: "package/link",
  });
}

const isRecord = (value: PackedJsonValue | undefined): value is { readonly [key: string]: PackedJsonValue } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function checkPackedManifest(pkg: string, pkgJson: PackedManifest): void {
  for (const [dep, range] of Object.entries(pkgJson.dependencies ?? {})) {
    if (range.includes("workspace:")) fail(`${pkg} packed dependency ${dep} still ${range}`);
  }
  if (Object.keys(pkgJson.devDependencies ?? {}).length > 0) fail(`${pkg} packed manifest carries devDependencies`);
  for (const script of Object.keys(pkgJson.scripts ?? {})) {
    if (script !== "prepack") fail(`${pkg} packed manifest carries dead script ${script}`);
  }
  if (isRecord(pkgJson.exports) && "./bin" in pkgJson.exports) fail(`${pkg} packed manifest exports ./bin`);
}

export function checkBinImportFootgun(dir: string): void {
  writeFileSync(
    join(dir, "import-bin.mjs"),
    `await import("./node_modules/@capcli/cli/dist/bin.wire.js");\nawait import("./node_modules/@capcli/cli/dist/remote-bin.wire.js");\nconsole.log("bin import inert");\n`,
  );
  const inert = run([process.execPath, "run", "import-bin.mjs"], dir);
  if (inert.code !== 0 || !inert.out.includes("bin import inert")) fail(`importing bin files must be inert: ${inert.out}`);
  writeFileSync(join(dir, "import-bin-export.mjs"), `await import("@capcli/cli/bin");\n`);
  const exported = run([process.execPath, "run", "import-bin-export.mjs"], dir);
  if (exported.code === 0) fail("@capcli/cli/bin export must not resolve");
}

export function checkInstalledSeedVerify(installDir: string, bin: readonly string[]): void {
  setStep("smoke:seed-verify");
  const work = makeTempDir("capcli-pack-seed-");
  const stateDir = join(work, ".capcli");
  const init = run([...bin, "init", "--seed"], work, { CAPCLI_STATE_DIR: stateDir });
  if (init.code !== 0) fail(`installed init --seed: ${init.out}`);
  const rootKey = readFileSync(join(stateDir, "private", "keys", "root.key"), "utf8").trim();
  const verify = run([...bin, "verify"], work, { CAPCLI_STATE_DIR: stateDir, CAPCLI_PERMIT: rootKey });
  if (verify.code !== 0) fail(`installed verify after init --seed: ${verify.out}`);
  checkSurfaceTamper(installDir);
  checkTsLibCoTamper(installDir, work, stateDir, rootKey);
  checkMissingTypescript(installDir, work, stateDir, rootKey);
  removeTree(work);
}

function freshInstallCopy(installDir: string): { dir: string; bin: string[] } {
  const dir = makeTempDir("capcli-pack-copy-");
  copyTree(installDir, dir, false);
  return { dir, bin: [process.execPath, join(dir, "node_modules", "@capcli", "cli", "dist", "bin.wire.js")] };
}

function checkSurfaceTamper(installDir: string): void {
  for (const rel of [
    ["sdk", "GUIDE.md"],
    ["sdk", "examples", "minimal.cell.ts"],
  ]) {
    const shipped = join(installDir, "node_modules", "@capcli", "surface", "assets", ...rel);
    if (!existsSync(shipped) || readFileSync(shipped, "utf8").length === 0) fail(`surface assets missing shipped ${rel.join("/")}`);
  }
  const copy = freshInstallCopy(installDir);
  const asset = join(copy.dir, "node_modules", "@capcli", "surface", "assets", "sdk", "index.ts");
  const original = readFileSync(asset, "utf8");
  const work = makeTempDir("capcli-pack-tamper-");
  try {
    writeFileSync(asset, `${original}\nexport const tampered = true;\n`);
    const init = run([...copy.bin, "init", "--seed"], work, { CAPCLI_STATE_DIR: join(work, ".capcli") });
    if (init.code === 0 || !init.out.includes("E_SCHEMA_DRIFT")) fail(`tampered surface asset must fail typed: ${init.out}`);
  } finally {
    removeTree(work);
    removeTree(copy.dir);
  }
}

function checkTsLibCoTamper(installDir: string, work: string, stateDir: string, rootKey: string): void {
  const copy = freshInstallCopy(installDir);
  const libDir = join(copy.dir, "node_modules", "@capcli", "governance", "assets", "ts-lib");
  const libPath = join(libDir, "lib.d.ts");
  const manifestPath = join(libDir, "manifest.json");
  const originalLib = readFileSync(libPath, "utf8");
  const originalManifest = readFileSync(manifestPath, "utf8");
  try {
    const tamperedLib = `${originalLib}\ndeclare const tampered: true;\n`;
    writeFileSync(libPath, tamperedLib);
    const manifest: { version: string; files: Record<string, string> } = JSON.parse(originalManifest);
    manifest.files["lib.d.ts"] = sha256Hex(tamperedLib);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const verify = run([...copy.bin, "verify"], work, { CAPCLI_STATE_DIR: stateDir, CAPCLI_PERMIT: rootKey });
    if (verify.code === 0 || !verify.out.includes("E_SCHEMA_DRIFT")) fail(`co-tampered ts-lib must fail typed: ${verify.out}`);
  } finally {
    removeTree(copy.dir);
  }
}

function checkMissingTypescript(installDir: string, work: string, stateDir: string, rootKey: string): void {
  const copy = freshInstallCopy(installDir);
  const tsDir = join(copy.dir, "node_modules", "typescript");
  if (!existsSync(tsDir)) fail("installed typescript missing before missing-dep probe");
  try {
    removeTree(tsDir);
    const version = run([...copy.bin, "--version"], work);
    if (version.code !== 0 || !version.out.includes("capcli")) fail(`--version without typescript: ${version.out}`);
    const help = run([...copy.bin, "--help"], work);
    if (help.code !== 0 || !help.out.includes("Usage: capcli")) fail(`--help without typescript: ${help.out}`);
    const verify = run([...copy.bin, "verify"], work, { CAPCLI_STATE_DIR: stateDir, CAPCLI_PERMIT: rootKey });
    if (verify.code === 0 || !verify.out.includes("E_IO_UPSTREAM") || !verify.out.includes("missing dependency"))
      fail(`verify without typescript must fail typed missing dependency: ${verify.out}`);
  } finally {
    removeTree(copy.dir);
  }
}

export function checkNpmPackManifests(destDir: string): void {
  for (const pkg of listPackageNames(ROOT_DIR)) {
    setStep(`npm-pack-manifest:${pkg}`);
    const { code, out } = run(
      [...npmCommand(), "pack", "--ignore-scripts", "--pack-destination", destDir],
      join(ROOT_DIR, "packages", pkg),
    );
    if (code !== 0) fail(`npm pack ${pkg}: ${out}`);
    const tgz = readdirSync(destDir).find((f) => f.startsWith(`capcli-${pkg}-`) && f.endsWith(".tgz"));
    if (tgz === undefined) fail(`npm pack ${pkg}: no tarball`);
    const manifest: PackedManifest = JSON.parse(tarballText(join(destDir, tgz), "package/package.json"));
    for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
      if (range.includes("workspace:")) fail(`npm pack ${pkg} dependency ${dep} still ${range}`);
    }
    removeTree(join(destDir, tgz));
  }
}
