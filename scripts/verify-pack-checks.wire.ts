import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DiagCode } from "../packages/protocol/src/index.js";
import { packageNames } from "./pack-packages.wire.js";
import { npmCommand, tarFileCommand } from "./shared.wire.js";

const verifyPackRootDir: string = resolve(import.meta.dir, "..");

type PackedJsonValue = string | number | boolean | null | readonly PackedJsonValue[] | { readonly [key: string]: PackedJsonValue };

interface PackedManifest {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly scripts?: Readonly<Record<string, string>>;
  readonly exports?: PackedJsonValue;
}

export function fail(message: string): never {
  console.error(`verify-pack: FAIL ${message}`);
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
  const proc = Bun.spawnSync([...cmd], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: childEnv,
  });
  return { code: proc.exitCode, out: `${proc.stdout.toString()}${proc.stderr.toString()}` };
}

export function normalizeTarEntryPath(path: string): string {
  return path.replace(/\r$/, "").replaceAll("\\", "/");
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
  const tar = tarFileCommand(tgz, "-xzOf", [path]);
  const { code, out } = run(tar.cmd, tar.cwd);
  if (code !== 0) fail(`tar read ${path} in ${tgz}: ${out}`);
  return out;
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
  const inert = run(["bun", "run", "import-bin.mjs"], dir);
  if (inert.code !== 0 || !inert.out.includes("bin import inert")) fail(`importing bin files must be inert: ${inert.out}`);
  writeFileSync(join(dir, "import-bin-export.mjs"), `await import("@capcli/cli/bin");\n`);
  const exported = run(["bun", "run", "import-bin-export.mjs"], dir);
  if (exported.code === 0) fail("@capcli/cli/bin export must not resolve");
}

export function checkInstalledSeedVerify(installDir: string, bin: readonly string[]): void {
  const work = mkdtempSync(join(tmpdir(), "capcli-pack-seed-"));
  const stateDir = join(work, ".capcli");
  const init = run([...bin, "init", "--seed"], work, { CAPCLI_STATE_DIR: stateDir });
  if (init.code !== 0) fail(`installed init --seed: ${init.out}`);
  const rootKey = readFileSync(join(stateDir, "private", "keys", "root.key"), "utf8").trim();
  const verify = run([...bin, "verify"], work, { CAPCLI_STATE_DIR: stateDir, CAPCLI_PERMIT: rootKey });
  if (verify.code !== 0) fail(`installed verify after init --seed: ${verify.out}`);
  checkSurfaceTamper(installDir, bin);
  checkTsLibCoTamper(installDir, bin, work, stateDir, rootKey);
  checkMissingTypescript(installDir, bin, work, stateDir, rootKey);
  rmSync(work, { recursive: true, force: true });
}

function checkSurfaceTamper(installDir: string, bin: readonly string[]): void {
  for (const rel of [
    ["sdk", "GUIDE.md"],
    ["sdk", "examples", "minimal.cell.ts"],
  ]) {
    const shipped = join(installDir, "node_modules", "@capcli", "surface", "assets", ...rel);
    if (!existsSync(shipped) || readFileSync(shipped, "utf8").length === 0) fail(`surface assets missing shipped ${rel.join("/")}`);
  }
  const asset = join(installDir, "node_modules", "@capcli", "surface", "assets", "sdk", "index.ts");
  const original = readFileSync(asset, "utf8");
  const work = mkdtempSync(join(tmpdir(), "capcli-pack-tamper-"));
  try {
    writeFileSync(asset, `${original}\nexport const tampered = true;\n`);
    const init = run([...bin, "init", "--seed"], work, { CAPCLI_STATE_DIR: join(work, ".capcli") });
    if (init.code === 0 || !init.out.includes(DiagCode.E_SCHEMA_DRIFT)) fail(`tampered surface asset must fail typed: ${init.out}`);
  } finally {
    writeFileSync(asset, original);
    rmSync(work, { recursive: true, force: true });
  }
}

function checkTsLibCoTamper(installDir: string, bin: readonly string[], work: string, stateDir: string, rootKey: string): void {
  const libDir = join(installDir, "node_modules", "@capcli", "governance", "assets", "ts-lib");
  const libPath = join(libDir, "lib.d.ts");
  const manifestPath = join(libDir, "manifest.json");
  const originalLib = readFileSync(libPath, "utf8");
  const originalManifest = readFileSync(manifestPath, "utf8");
  try {
    const tamperedLib = `${originalLib}\ndeclare const tampered: true;\n`;
    writeFileSync(libPath, tamperedLib);
    const manifest: { version: string; files: Record<string, string> } = JSON.parse(originalManifest);
    manifest.files["lib.d.ts"] = createHash("sha256").update(tamperedLib).digest("hex");
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const verify = run([...bin, "verify"], work, { CAPCLI_STATE_DIR: stateDir, CAPCLI_PERMIT: rootKey });
    if (verify.code === 0 || !verify.out.includes(DiagCode.E_SCHEMA_DRIFT)) fail(`co-tampered ts-lib must fail typed: ${verify.out}`);
  } finally {
    writeFileSync(libPath, originalLib);
    writeFileSync(manifestPath, originalManifest);
  }
}

function checkMissingTypescript(installDir: string, bin: readonly string[], work: string, stateDir: string, rootKey: string): void {
  const tsDir = join(installDir, "node_modules", "typescript");
  if (!existsSync(tsDir)) fail("installed typescript missing before missing-dep probe");
  renameSync(tsDir, `${tsDir}.bak`);
  try {
    const version = run([...bin, "--version"], work);
    if (version.code !== 0 || !version.out.includes("capcli")) fail(`--version without typescript: ${version.out}`);
    const help = run([...bin, "--help"], work);
    if (help.code !== 0 || !help.out.includes("Usage: capcli")) fail(`--help without typescript: ${help.out}`);
    const verify = run([...bin, "verify"], work, { CAPCLI_STATE_DIR: stateDir, CAPCLI_PERMIT: rootKey });
    if (verify.code === 0 || !verify.out.includes(DiagCode.E_IO_UPSTREAM) || !verify.out.includes("missing dependency"))
      fail(`verify without typescript must fail typed missing dependency: ${verify.out}`);
  } finally {
    renameSync(`${tsDir}.bak`, tsDir);
  }
}

export function checkNpmPackManifests(destDir: string): void {
  for (const pkg of packageNames(verifyPackRootDir)) {
    const { code, out } = run(
      [...npmCommand(), "pack", "--ignore-scripts", "--pack-destination", destDir],
      join(verifyPackRootDir, "packages", pkg),
    );
    if (code !== 0) fail(`npm pack ${pkg}: ${out}`);
    const tgz = readdirSync(destDir).find((f) => f.startsWith(`capcli-${pkg}-`) && f.endsWith(".tgz"));
    if (tgz === undefined) fail(`npm pack ${pkg}: no tarball`);
    const manifest: PackedManifest = JSON.parse(tarballText(join(destDir, tgz), "package/package.json"));
    for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
      if (range.includes("workspace:")) fail(`npm pack ${pkg} dependency ${dep} still ${range}`);
    }
    rmSync(join(destDir, tgz), { force: true });
  }
}
