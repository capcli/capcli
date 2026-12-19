import { existsSync, unlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { readCappedStreamAdapter, writeFileAtomicAdapter } from "@capcli/engine";
import { type JcsValue, type ResourceSpec, createCapcliError, isPlainObject } from "@capcli/protocol";
import { parseJcs } from "@capcli/sdk";
import { type CellModuleDescriptor, isCellModuleDescriptor } from "./registry-mapper.core";
import type { ScenarioHarnessArtifacts, ScenarioRunOutcome } from "./verify.types";

const CELL_BOOTSTRAP = `import { parseJcs, canonicalizeJcs, assertStrictJcs } from "@capcli/sdk";
const request = parseJcs(await Bun.file(new URL("./descriptors.request.json", import.meta.url)).text());
const pick = (ns) => {
  if (Object.hasOwn(ns, "default")) return ns.default;
  return Object.values(ns).find((v) => typeof v === "object" && v !== null);
};
const out = { cells: {}, resources: {}, errors: {} };
for (const p of request.cells) {
  try {
    const mod = pick(await import(p));
    out.cells[mod.manifest.id] = { manifest: mod.manifest, fixtures: mod.fixtures, filePath: p };
  } catch (e) {
    out.errors[p] = e instanceof Error ? e.message : String(e);
  }
}
for (const p of request.resources) {
  try {
    const mod = pick(await import(p));
    out.resources[mod.id] = mod;
  } catch (e) {
    out.errors[p] = e instanceof Error ? e.message : String(e);
  }
}
await new Response(canonicalizeJcs(assertStrictJcs(out))).body.pipeTo(Bun.stdout.writer());
`;

const SCENARIO_BOOTSTRAP = `import { createScenarioHarness } from ${JSON.stringify(new URL("./scenario-run.wire.ts", import.meta.url).href)};
import { openEngineStore } from "@capcli/engine";
const request = JSON.parse(await Bun.file(new URL("./scenarios.request.json", import.meta.url)).text());
const store = openEngineStore(request.snapPath);
const out = [];
for (const s of request.scenarios) {
  try {
    const mod = await import(s.filePath);
    const spec = Object.hasOwn(mod, "default")
      ? mod.default
      : Object.values(mod).find((v) => typeof v === "object" && v !== null && Object.hasOwn(v, "run") && Object.hasOwn(v, "scopeKey"));
    const harness = createScenarioHarness(store, request.stagingDir, request.artifacts, spec.scopeKey, request.startMs);
    spec.run(harness);
    out.push({ id: s.id, ok: true, code: "", message: "" });
  } catch (e) {
    const code = e !== null && typeof e === "object" && e.diagnostic !== undefined && typeof e.diagnostic.code === "string"
      ? e.diagnostic.code
      : "E_VERIFY_SCENARIO";
    out.push({ id: s.id, ok: false, code, message: e instanceof Error ? e.message : String(e) });
  }
}
store.close();
await new Response(JSON.stringify({ outcomes: out })).body.pipeTo(Bun.stdout.writer());
`;

const CELL_BOOTSTRAP_PATH = ".capcli/load-bootstrap.ts";
const CELL_REQUEST_PATH = ".capcli/descriptors.request.json";
const SCENARIO_BOOTSTRAP_PATH = ".capcli/scenario-runner.ts";
const SCENARIO_REQUEST_PATH = ".capcli/scenarios.request.json";
const MAX_DESCRIPTOR_BYTES = 64 * 1024 * 1024;
const LOAD_TIMEOUT_MS = 60_000;
const SCENARIO_TIMEOUT_MS = 120_000;

export interface StagedCellDescriptor {
  readonly manifest: CellModuleDescriptor["manifest"];
  readonly fixtures: CellModuleDescriptor["fixtures"];
  readonly filePath: string;
}

export interface StagedLoadResult {
  readonly cells: Readonly<Record<string, StagedCellDescriptor>>;
  readonly cellFilePaths: Readonly<Record<string, string>>;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly errors: Readonly<Record<string, string>>;
}

const isResourceSpecValue = (o: object): o is ResourceSpec =>
  Object.hasOwn(o, "id") && Object.hasOwn(o, "http") && Object.hasOwn(o, "operations") && Object.hasOwn(o, "vault_refs");

interface SpawnOutcome {
  readonly code: number;
  readonly stdout: Uint8Array;
}

async function spawnIsolatedLoader(
  stagingDir: string,
  bootstrapPath: string,
  timeoutMs: number,
  killOnOverflow: boolean,
): Promise<SpawnOutcome> {
  const bootstrapFile = join(stagingDir, bootstrapPath);
  const proc = Bun.spawn({
    cmd: [process.execPath, bootstrapFile],
    cwd: stagingDir,
    env: { BUN_BE_BUN: "1" },
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  const [outBytes, , code] = await Promise.all([
    readCappedStreamAdapter(proc.stdout, MAX_DESCRIPTOR_BYTES, "staged descriptor stdout", killOnOverflow ? () => proc.kill() : undefined),
    readCappedStreamAdapter(proc.stderr, 1_048_576, "staged descriptor stderr"),
    proc.exited,
  ]);
  return { code, stdout: outBytes };
}

function writeBootstrapFile(stagingDir: string, relPath: string, contents: string): void {
  writeFileAtomicAdapter(join(stagingDir, relPath), new TextEncoder().encode(contents), { mode: 0o600 });
}

export async function loadStagedExportsAdapter(
  stagingDir: string,
  cellFilePaths: readonly string[],
  resourceFilePaths: readonly string[],
): Promise<StagedLoadResult> {
  writeBootstrapFile(stagingDir, CELL_BOOTSTRAP_PATH, CELL_BOOTSTRAP);
  writeBootstrapFile(stagingDir, CELL_REQUEST_PATH, JSON.stringify({ cells: cellFilePaths, resources: resourceFilePaths }));
  const outcome = await spawnIsolatedLoader(stagingDir, CELL_BOOTSTRAP_PATH, LOAD_TIMEOUT_MS, true);
  if (outcome.code !== 0) throw createCapcliError("E_VERIFY_COMPILE", `staged module loader exited ${outcome.code}`, "cell");
  return parseLoadResult(new TextDecoder().decode(outcome.stdout));
}

const readCellDescriptor = (v: JcsValue): CellModuleDescriptor | null => {
  if (!isPlainObject(v) || !isCellModuleDescriptor(v)) return null;
  return v;
};

function parseLoadResult(text: string): StagedLoadResult {
  const doc = parseJcs(text);
  const cells: Record<string, StagedCellDescriptor> = {};
  const cellFilePaths: Record<string, string> = {};
  const resources: Record<string, ResourceSpec> = {};
  const errors: Record<string, string> = {};
  if (!isPlainObject(doc)) throw createCapcliError("E_VERIFY_COMPILE", "descriptor loader output not an object", "cell");
  const rawCells = doc["cells"];
  if (isPlainObject(rawCells))
    for (const [id, v] of Object.entries(rawCells)) {
      const filePath = isPlainObject(v) && typeof v["filePath"] === "string" ? v["filePath"] : "";
      const desc = readCellDescriptor(v);
      if (desc !== null) {
        cells[id] = { manifest: desc.manifest, fixtures: desc.fixtures, filePath };
        cellFilePaths[id] = filePath;
      } else errors[id] = "invalid cell descriptor";
    }
  const rawResources = doc["resources"];
  if (isPlainObject(rawResources))
    for (const [id, v] of Object.entries(rawResources))
      if (isPlainObject(v) && isResourceSpecValue(v)) resources[id] = v;
      else errors[id] = "invalid resource descriptor";
  const rawErrors = doc["errors"];
  if (isPlainObject(rawErrors)) for (const [path, v] of Object.entries(rawErrors)) if (typeof v === "string") errors[path] = v;
  return { cells, cellFilePaths, resources, errors };
}

export async function runScenarioBundleAdapter(
  stagingDir: string,
  snapPath: string,
  scenarioFiles: readonly string[],
  harnessArtifacts: ScenarioHarnessArtifacts,
  startMs: number,
): Promise<readonly ScenarioRunOutcome[]> {
  if (scenarioFiles.length === 0) return [];
  writeBootstrapFile(stagingDir, SCENARIO_BOOTSTRAP_PATH, SCENARIO_BOOTSTRAP);
  writeBootstrapFile(
    stagingDir,
    SCENARIO_REQUEST_PATH,
    JSON.stringify({
      stagingDir,
      snapPath,
      startMs,
      artifacts: harnessArtifacts,
      scenarios: scenarioFiles.map((filePath) => ({ id: filePath, filePath })),
    }),
  );
  const outcome = await spawnIsolatedLoader(stagingDir, SCENARIO_BOOTSTRAP_PATH, SCENARIO_TIMEOUT_MS, false);
  const doc: ReturnType<typeof parseJcs> = parseJcs(new TextDecoder().decode(outcome.stdout));
  if (outcome.code !== 0 || !isPlainObject(doc) || !Array.isArray(doc["outcomes"])) {
    return [{ id: "scenario-runner", ok: false, code: "E_VERIFY_SCENARIO", message: `scenario runner exited ${outcome.code}` }];
  }
  const results: ScenarioRunOutcome[] = [];
  for (const v of doc["outcomes"]) {
    if (!isPlainObject(v)) continue;
    const id = typeof v["id"] === "string" ? v["id"] : "scenario";
    const ok = v["ok"] === true;
    const code = typeof v["code"] === "string" && v["code"].length > 0 ? v["code"] : "E_VERIFY_SCENARIO";
    const message = typeof v["message"] === "string" ? v["message"] : "scenario failure";
    results.push({ id, ok, code, message });
  }
  return results;
}

export function bundleCellWorkersAdapter(
  stagingDir: string,
  entryPaths: Readonly<Record<string, string>>,
): Readonly<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  for (const [id, entryPath] of Object.entries(entryPaths).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const wrapper = join(dirname(entryPath), `.__worker_${id}.ts`);
    writeFileAtomicAdapter(
      wrapper,
      new TextEncoder().encode(
        `import { runWorkerEntrypoint } from "@capcli/sdk";\nimport * as ns from ${JSON.stringify(`./${relativePosix(dirname(entryPath), entryPath)}`)};\nconst mod = Object.hasOwn(ns, "default") ? ns.default : Object.values(ns).find((v) => typeof v === "object" && v !== null && Object.hasOwn(v, "manifest") && Object.hasOwn(v, "handle") && Object.hasOwn(v, "fixtures"));\nvoid runWorkerEntrypoint(mod);\n`,
      ),
      { mode: 0o600 },
    );
    try {
      const res = Bun.spawnSync([process.execPath, "build", "--target=bun", "--minify", "--format=esm", wrapper], { cwd: stagingDir });
      if (res.exitCode !== 0)
        throw createCapcliError(
          "E_VERIFY_COMPILE",
          `bundle failed for ${id}: ${new TextDecoder().decode(res.stderr).slice(0, 2000)}`,
          "cell",
        );
      out[id] = new Uint8Array(res.stdout);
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
