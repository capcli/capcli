import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DiagCode, decodeUtf8Lossy, isArrayOf, objectEntries, utf8Bytes } from "@capcli/protocol";
import { type JcsValue, cmpLex, createCapcliError, isPlainObject, parseJcs } from "@capcli/protocol";
import { chmodSync, existsSync, mkdtempSync, removeTreeSync, spawnProcess, spawnSyncProcess, unlinkSync } from "@capcli/runtime";
import { readCappedStream, writeAtomicBytes as writeFileAtomic } from "@capcli/runtime";
import { CELL_BOOTSTRAP, SCENARIO_BOOTSTRAP } from "./bundler-bootstrap.types.js";
import type { ScenarioHarnessArtifacts, ScenarioRunOutcome } from "./verify.types.js";

const CELL_BOOTSTRAP_PATH = ".capcli/load-bootstrap.ts";
const CELL_REQUEST_PATH = ".capcli/descriptors.request.json";
const SCENARIO_BOOTSTRAP_PATH = ".capcli/scenario-runner.ts";
const SCENARIO_REQUEST_PATH = ".capcli/scenarios.request.json";
const MAX_DESCRIPTOR_BYTES = 64 * 1024 * 1024;
const LOAD_TIMEOUT_MS = 60_000;
const SCENARIO_TIMEOUT_MS = 120_000;

interface StagedLoadResult {
  readonly rawCells: readonly JcsValue[];
  readonly rawResources: readonly JcsValue[];
  readonly errors: Readonly<Record<string, string>>;
}

interface SpawnOutcome {
  readonly code: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

const scrubbedEnv = (home: string): Record<string, string> => ({
  BUN_BE_BUN: "1",
  HOME: home,
  TMPDIR: home,
  ...(process.env["PATH"] !== undefined ? { PATH: process.env["PATH"] } : {}),
});

const assertLoaderSandboxPolicy = (): void => {
  if (process.env["CAPCLI_ENV"] === "prod" || process.env["CAPCLI_WORKER_SANDBOX"] === "required")
    throw createCapcliError({
      code: DiagCode.E_WORKER_CRASH,
      remedy:
        "E_SANDBOX_UNAVAILABLE: descriptor/scenario loader sandbox required but unavailable; refusing unsandboxed staged-code execution in prod",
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
  const bootstrapFile = join(stagingDir, bootstrapPath);
  const cwd = mkdtempSync(join(tmpdir(), "capcli-loader-"));
  chmodSync(cwd, 0o700);
  try {
    const proc = spawnProcess({
      cmd: [process.execPath, "--smol", "--no-install", "run", bootstrapFile],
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
    removeTreeSync(cwd, { recursive: true, force: true });
  }
}

function writeBootstrapFile(stagingDir: string, relPath: string, contents: string): void {
  writeFileAtomic(join(stagingDir, relPath), utf8Bytes(contents), { mode: 0o600 });
}

export async function loadStagedExportsAdapter(
  stagingDir: string,
  cellFilePaths: readonly string[],
  resourceFilePaths: readonly string[],
): Promise<StagedLoadResult> {
  writeBootstrapFile(stagingDir, CELL_BOOTSTRAP_PATH, CELL_BOOTSTRAP);
  writeBootstrapFile(stagingDir, CELL_REQUEST_PATH, JSON.stringify({ cells: cellFilePaths, resources: resourceFilePaths }));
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

const parseRawErrors = (raw: JcsValue | undefined, errors: Record<string, string>): void => {
  if (!isPlainObject(raw)) return;
  for (const [path, v] of objectEntries(raw)) if (typeof v === "string") errors[path] = v;
};

function parseLoadResult(text: string): StagedLoadResult {
  const doc = parseJcs(text);
  const errors: Record<string, string> = {};
  if (!isPlainObject(doc))
    throw createCapcliError({ code: DiagCode.E_VERIFY_COMPILE, remedy: "descriptor loader output not an object", culprit: "cell" });
  if (!isArrayOf(doc["cells"]))
    throw createCapcliError({ code: DiagCode.E_VERIFY_COMPILE, remedy: "descriptor loader cells must be an array", culprit: "cell" });
  if (!isArrayOf(doc["resources"]))
    throw createCapcliError({ code: DiagCode.E_VERIFY_COMPILE, remedy: "descriptor loader resources must be an array", culprit: "cell" });
  const rawCells: readonly JcsValue[] = doc["cells"];
  const rawResources: readonly JcsValue[] = doc["resources"];
  parseRawErrors(doc["errors"], errors);
  return { rawCells, rawResources, errors };
}

export async function runScenarioBundleAdapter(input: {
  readonly stagingDir: string;
  readonly bundleDir: string;
  readonly snapPath: string;
  readonly scenarioFiles: readonly string[];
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
      scenarios: scenarioFiles.map((filePath) => ({ id: filePath, filePath })),
    }),
  );
  const outcome = await spawnIsolatedLoader(stagingDir, SCENARIO_BOOTSTRAP_PATH, SCENARIO_TIMEOUT_MS, false);
  const failure = (): readonly ScenarioRunOutcome[] => [
    {
      id: "scenario-runner",
      ok: false,
      code: DiagCode.E_VERIFY_SCENARIO,
      message: `scenario runner exited ${outcome.code}: ${decodeUtf8Lossy(outcome.stderr).slice(0, 2000)}`,
    },
  ];
  let doc: ReturnType<typeof parseJcs>;
  try {
    doc = parseJcs(decodeUtf8Lossy(outcome.stdout));
  } catch {
    return failure();
  }
  if (outcome.code !== 0 || !isPlainObject(doc) || !isArrayOf(doc["outcomes"])) return failure();
  return doc["outcomes"].filter(isPlainObject).map((v) => ({
    id: typeof v["id"] === "string" ? v["id"] : "scenario",
    ok: v["ok"] === true,
    code: typeof v["code"] === "string" && v["code"].length > 0 ? v["code"] : DiagCode.E_VERIFY_SCENARIO,
    message: typeof v["message"] === "string" ? v["message"] : "scenario failure",
  }));
}

export function bundleCellWorkersAdapter(
  stagingDir: string,
  entryPaths: Readonly<Record<string, string>>,
): Readonly<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  for (const [id, entryPath] of objectEntries(entryPaths).sort(([a], [b]) => cmpLex(a, b))) {
    const wrapper = join(dirname(entryPath), `.__worker_${id}.ts`);
    writeFileAtomic(
      wrapper,
      utf8Bytes(
        `import { runWorkerEntrypoint } from "@capcli/sdk";\nimport * as ns from ${JSON.stringify(`./${relativePosix(dirname(entryPath), entryPath)}`)};\nconst mod = Object.hasOwn(ns, "default") ? ns.default : Object.values(ns).find((v) => typeof v === "object" && v !== null && Object.hasOwn(v, "manifest") && Object.hasOwn(v, "handle") && Object.hasOwn(v, "fixtures")) ?? (Object.hasOwn(ns, "manifest") && Object.hasOwn(ns, "handle") && Object.hasOwn(ns, "fixtures") ? { manifest: ns.manifest, handle: ns.handle, fixtures: ns.fixtures, upcastState: ns.upcastState, upcastSignal: ns.upcastSignal } : undefined);\nvoid runWorkerEntrypoint(mod);\n`,
      ),
      { mode: 0o600 },
    );
    try {
      const res = spawnSyncProcess(
        [process.execPath, "--smol", "--no-install", "build", "--target=bun", "--conditions=worker", "--minify", "--format=esm", wrapper],
        { cwd: stagingDir, env: scrubbedEnv(stagingDir) },
      );
      if (res.exitCode !== 0)
        throw createCapcliError({
          code: DiagCode.E_VERIFY_COMPILE,
          remedy: `bundle failed for ${id}: ${decodeUtf8Lossy(res.stderr).slice(0, 2000)}`,
          culprit: "cell",
        });
      out[id] = res.stdout;
    } finally {
      if (existsSync(wrapper)) unlinkSync(wrapper);
    }
  }
  return out;
}

function relativePosix(from: string, to: string): string {
  const rel = relative(from, to).replace(/\\/g, "/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}
