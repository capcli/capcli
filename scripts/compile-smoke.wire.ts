import { createHash } from "node:crypto";
import { constants, accessSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { IS_WINDOWS, ROOT_DIR, makeTempDir, runSync, walkRelativeFiles } from "./shared.wire.js";

const rootDir = ROOT_DIR;
const binRel = IS_WINDOWS ? "dist/capcli.exe" : "dist/capcli";
const binPath = join(rootDir, binRel);
const SIZE_CAP = 167772160;

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function fail(assertion: string, detail: string): never {
  console.error(`compile-smoke: FAIL ${assertion}: ${detail}`);
  process.exit(1);
}

function run(cmd: readonly string[], cwd: string, env?: Readonly<Record<string, string>>): RunResult {
  const merged =
    env === undefined
      ? undefined
      : {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([key]) => !Object.keys(env).some((k) => k.toUpperCase() === key.toUpperCase())),
          ),
          ...env,
        };
  const result = runSync(cmd, cwd, merged);
  return { code: result.code, stdout: result.stdout, stderr: result.stderr };
}

async function reproducibilityHash(): Promise<string> {
  const relFiles: string[] = [];
  for (const pkg of readdirSync(join(rootDir, "packages"), { withFileTypes: true })) {
    if (!pkg.isDirectory()) continue;
    const distDir = join(rootDir, "packages", pkg.name, "dist");
    if (existsSync(distDir)) relFiles.push(...walkRelativeFiles(distDir, `packages/${pkg.name}/dist`));
  }
  relFiles.sort();
  relFiles.push(binRel);
  const hash = createHash("sha256");
  for (const rel of relFiles) {
    hash.update(rel);
    hash.update(await Bun.file(join(rootDir, rel)).bytes());
  }
  return hash.digest("hex");
}

function checkTypedFailure(assertion: string, result: RunResult, requireTraceId: boolean): void {
  if (result.code === 0) fail(assertion, `expected nonzero exit, stdout=${result.stdout} stderr=${result.stderr}`);
  if (!result.stdout.split("\n").some((line) => line.startsWith("! err="))) {
    fail(assertion, `stdout missing ! err= line: ${result.stdout}`);
  }
  let parsed: { code?: unknown; trace_id?: unknown };
  try {
    parsed = JSON.parse(result.stderr);
  } catch {
    fail(assertion, `stderr is not JSON: ${result.stderr}`);
  }
  if (!parsed.code) fail(assertion, `stderr JSON missing code: ${result.stderr}`);
  if (requireTraceId && !parsed.trace_id) fail(assertion, `stderr JSON missing trace_id: ${result.stderr}`);
}

function restrictedPathEnv(): Record<string, string> {
  if (!IS_WINDOWS) return { PATH: "/usr/bin:/bin" };
  return { PATH: join(process.env["SystemRoot"] ?? "C:\\Windows", "System32") };
}

async function checkReproducibility(): Promise<void> {
  const firstHash = await reproducibilityHash();
  for (const script of ["build", "compile"]) {
    const result = run([process.execPath, "run", script], rootDir);
    if (result.code !== 0) fail(`bun run ${script}`, `${result.stdout}${result.stderr}`);
  }
  const secondHash = await reproducibilityHash();
  if (firstHash !== secondHash) fail("reproducibility hash", `${firstHash} != ${secondHash}`);
  const status = run([IS_WINDOWS ? "git.exe" : "git", "status", "--porcelain"], rootDir);
  if (status.code !== 0 || status.stdout.trim().length > 0) fail("clean git status", status.stdout + status.stderr);
}

function checkBinaryBasics(): void {
  if (!existsSync(binPath)) fail("compiled binary exists", binPath);
  if (!IS_WINDOWS) {
    try {
      accessSync(binPath, constants.X_OK);
    } catch {
      fail("compiled binary executable", binPath);
    }
  }
  const size = statSync(binPath).size;
  if (size >= SIZE_CAP) fail("binary size cap", `${size} >= ${SIZE_CAP}`);
  const invalid = run([binPath, "--__capcli_invalid_flag__"], rootDir);
  if (invalid.code !== 1) fail("invalid flag exit code", `exit ${invalid.code}: ${invalid.stdout}${invalid.stderr}`);
  checkTypedFailure("invalid flag", invalid, false);
}

async function main(): Promise<void> {
  await checkReproducibility();
  checkBinaryBasics();

  const seedDir = makeTempDir("capcli-smoke-seed-");
  try {
    const init = run([binPath, "init", "--seed"], seedDir, restrictedPathEnv());
    if (init.code !== 0) fail("seed init", `${init.stdout}${init.stderr}`);
    if (!existsSync(join(seedDir, ".capcli"))) fail("seed init state dir", join(seedDir, ".capcli"));
  } finally {
    rmSync(seedDir, { recursive: true, force: true });
  }

  for (const verb of ["verify", "status"]) {
    const workDir = makeTempDir(`capcli-smoke-${verb}-`);
    try {
      checkTypedFailure(verb, run([binPath, verb], workDir, restrictedPathEnv()), true);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
  console.log("compile-smoke: ok");
}

await main();
