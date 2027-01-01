import { resolveWorkerSandboxMode } from "@capcli/engine";
import { DiagCode, cmpLex, createCapcliError, decodeUtf8Lossy, objectEntries, relativePosix, utf8Bytes } from "@capcli/protocol";
import {
  chmodPath,
  currentExecPath,
  currentPlatform,
  joinPath,
  makeTempDir,
  parentDir,
  pathExists,
  readCappedStream,
  readEnvVar,
  removeTree,
  spawnProcess,
  spawnSyncProcess,
  tempDir,
  unlinkFile,
  writeAtomicBytes,
  writeStderrJsonLog,
} from "@capcli/runtime";
import { CELL_BOOTSTRAP, SCENARIO_BOOTSTRAP } from "./bundler-bootstrap.core.js";
import { type StagedLoadResult, parseLoadResult, parseScenarioOutcomes } from "./bundler.core.js";
import type { ScenarioHarnessArtifacts, ScenarioRunOutcome, StagedScenarioFile } from "./verify.types.js";

const CELL_BOOTSTRAP_PATH = ".capcli/load-bootstrap.ts";
const CELL_REQUEST_PATH = ".capcli/descriptors.request.json";
const SCENARIO_BOOTSTRAP_PATH = ".capcli/scenario-runner.ts";
const SCENARIO_REQUEST_PATH = ".capcli/scenarios.request.json";
const MAX_DESCRIPTOR_BYTES = 64 * 1024 * 1024;
const LOAD_TIMEOUT_MS = 60_000;
const SCENARIO_TIMEOUT_MS = 120_000;

interface SpawnOutcome {
  readonly code: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

const scrubbedEnv = (home: string): Record<string, string> => {
  const path = readEnvVar("PATH");
  const systemRoot = currentPlatform() === "win32" ? readEnvVar("SystemRoot") : undefined;
  return {
    BUN_BE_BUN: "1",
    HOME: home,
    TMPDIR: home,
    ...(path !== undefined ? { PATH: path } : {}),
    ...(currentPlatform() === "win32"
      ? { TEMP: home, TMP: home, USERPROFILE: home, ...(systemRoot !== undefined ? { SystemRoot: systemRoot } : {}) }
      : {}),
  };
};

const assertLoaderSandboxPolicy = (): void => {
  if (resolveWorkerSandboxMode(undefined, undefined) === "required")
    throw createCapcliError({
      code: DiagCode.E_SANDBOX_UNAVAILABLE,
      remedy: "descriptor/scenario loader sandbox required but unavailable; refusing unsandboxed staged-code execution in prod",
      culprit: "engine",
    });
};

async function spawnIsolatedLoader(
  stagingDir: string,
  bootstrapPath: string,
  timeoutMs: number,
  killOnOverflow: boolean,
): Promise<SpawnOutcome> {
  assertLoaderSandboxPolicy();
  const bootstrapFile = joinPath(stagingDir, bootstrapPath);
  const cwd = makeTempDir(joinPath(tempDir(), "capcli-loader-"));
  chmodPath(cwd, 0o700);
  try {
    const proc = spawnProcess({
      cmd: [currentExecPath(), "--smol", "--no-install", "run", bootstrapFile],
      cwd,
      env: scrubbedEnv(cwd),
      timeoutMs,
    });
    const [outBytes, errBytes, code] = await Promise.all([
      readCappedStream(proc.stdout, MAX_DESCRIPTOR_BYTES, "staged descriptor stdout", killOnOverflow ? () => proc.kill() : undefined),
      readCappedStream(proc.stderr, 1_048_576, "staged descriptor stderr"),
      proc.exited,
    ]);
    return { code, stdout: outBytes, stderr: errBytes };
  } finally {
    try {
      removeTree(cwd);
    } catch (cleanupErr) {
      writeStderrJsonLog("loader_cwd_cleanup_failed", { dir: cwd, error: String(cleanupErr) });
    }
  }
}

function writeBootstrapFile(stagingDir: string, relPath: string, contents: string): void {
  writeAtomicBytes(joinPath(stagingDir, relPath), utf8Bytes(contents), { mode: 0o600 });
}

export async function loadStagedExports(
  stagingDir: string,
  cellFilePaths: readonly string[],
  resourceFilePaths: readonly string[],
  externalViewFilePaths: readonly string[],
): Promise<StagedLoadResult> {
  writeBootstrapFile(stagingDir, CELL_BOOTSTRAP_PATH, CELL_BOOTSTRAP);
  writeBootstrapFile(
    stagingDir,
    CELL_REQUEST_PATH,
    JSON.stringify({ cells: cellFilePaths, resources: resourceFilePaths, externalViews: externalViewFilePaths }),
  );
  const outcome = await spawnIsolatedLoader(stagingDir, CELL_BOOTSTRAP_PATH, LOAD_TIMEOUT_MS, true);
  if (outcome.code !== 0)
    throw createCapcliError({
      code: DiagCode.E_VERIFY_COMPILE,
      remedy: `staged module loader exited ${outcome.code}: ${decodeUtf8Lossy(outcome.stderr).slice(0, 2000)}`,
      culprit: "cell",
    });
  try {
    return parseLoadResult(decodeUtf8Lossy(outcome.stdout));
  } catch {
    throw createCapcliError({
      code: DiagCode.E_VERIFY_COMPILE,
      remedy: `descriptor loader output invalid: stdout=${decodeUtf8Lossy(outcome.stdout).slice(0, 500)} stderr=${decodeUtf8Lossy(outcome.stderr).slice(0, 1500)}`,
      culprit: "cell",
    });
  }
}

export async function runScenarioBundle(input: {
  readonly stagingDir: string;
  readonly bundleDir: string;
  readonly snapPath: string;
  readonly scenarioFiles: readonly StagedScenarioFile[];
  readonly harnessArtifacts: ScenarioHarnessArtifacts;
  readonly startMs: number;
}): Promise<readonly ScenarioRunOutcome[]> {
  const { stagingDir, bundleDir, snapPath, scenarioFiles, harnessArtifacts, startMs } = input;
  if (scenarioFiles.length === 0) return [];
  writeBootstrapFile(stagingDir, SCENARIO_BOOTSTRAP_PATH, SCENARIO_BOOTSTRAP);
  writeBootstrapFile(
    stagingDir,
    SCENARIO_REQUEST_PATH,
    JSON.stringify({
      bundleDir,
      snapPath,
      startMs,
      artifacts: harnessArtifacts,
      scenarios: scenarioFiles.map((entry) => ({
        id: entry.file_path,
        file_path: entry.file_path,
        module_id: entry.module_id ?? null,
      })),
    }),
  );
  const outcome = await spawnIsolatedLoader(stagingDir, SCENARIO_BOOTSTRAP_PATH, SCENARIO_TIMEOUT_MS, false);
  const outcomes = outcome.code === 0 ? parseScenarioOutcomes(decodeUtf8Lossy(outcome.stdout)) : null;
  if (outcomes !== null) return outcomes;
  return [
    {
      id: "scenario-runner",
      ok: false,
      code: DiagCode.E_VERIFY_SCENARIO,
      message: `scenario runner exited ${outcome.code}: ${decodeUtf8Lossy(outcome.stderr).slice(0, 2000)}`,
    },
  ];
}

const BUN_BANNER: Uint8Array = utf8Bytes("// @bun\n");

function stripBunBanner(bytes: Uint8Array): Uint8Array {
  if (bytes.length < BUN_BANNER.length) return bytes;
  for (let i = 0; i < BUN_BANNER.length; i++) if (bytes[i] !== BUN_BANNER[i]) return bytes;
  return bytes.slice(BUN_BANNER.length);
}

export function bundleCellWorkers(stagingDir: string, entryPaths: Readonly<Record<string, string>>): Readonly<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  for (const [id, entryPath] of objectEntries(entryPaths).sort(([a], [b]) => cmpLex(a, b))) {
    const wrapper = joinPath(parentDir(entryPath), `.__worker_${id}.ts`);
    writeAtomicBytes(
      wrapper,
      utf8Bytes(
        `import { runWorkerEntrypoint } from "@capcli/sdk";\nimport * as ns from ${JSON.stringify(relativePosix(parentDir(entryPath), entryPath))};\nconst mod = Object.hasOwn(ns, "default") ? ns.default : Object.values(ns).find((v) => typeof v === "object" && v !== null && Object.hasOwn(v, "manifest") && Object.hasOwn(v, "handle") && Object.hasOwn(v, "fixtures")) ?? (Object.hasOwn(ns, "manifest") && Object.hasOwn(ns, "handle") && Object.hasOwn(ns, "fixtures") ? { manifest: ns.manifest, handle: ns.handle, fixtures: ns.fixtures, upcastState: ns.upcastState, upcastSignal: ns.upcastSignal } : undefined);\nvoid runWorkerEntrypoint(mod, { readStdin: async () => { let text = ""; process.stdin.setEncoding("utf8"); for await (const chunk of process.stdin) text += chunk; return text; }, readMode: () => (process.env["CAPCLI_WORKER_MODE"] === "upcast" ? "upcast" : "turn"), writeLine: async (line) => { await new Promise((resolve, reject) => { process.stdout.write(line + "\\n", (err) => (err ? reject(err) : resolve())); }); } });\n`,
      ),
      { mode: 0o600 },
    );
    try {
      const res = spawnSyncProcess(
        [currentExecPath(), "--smol", "--no-install", "build", "--target=bun", "--conditions=worker", "--minify", "--format=esm", wrapper],
        { cwd: stagingDir, env: scrubbedEnv(stagingDir) },
      );
      if (res.exitCode !== 0)
        throw createCapcliError({
          code: DiagCode.E_VERIFY_COMPILE,
          remedy: `bundle failed for ${id}: ${decodeUtf8Lossy(res.stderr).slice(0, 2000)}`,
          culprit: "cell",
        });
      out[id] = stripBunBanner(res.stdout);
    } finally {
      try {
        if (pathExists(wrapper)) unlinkFile(wrapper);
      } catch (cleanupErr) {
        writeStderrJsonLog("worker_wrapper_cleanup_failed", { file: wrapper, error: String(cleanupErr) });
      }
    }
  }
  return out;
}
