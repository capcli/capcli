import { resolveWorkerSandboxMode } from "@capcli/engine";
import {
  DiagCode,
  type ExternalViewSpec,
  type JcsValue,
  type RegistryCellEntry,
  type RegistryRefEdge,
  type ResourceSpec,
  type SchemaNode,
  cmpLex,
  decodeCellFixturesCore,
  decodeCellManifestCore,
  decodeExternalViewSpecCore,
  decodeStruct,
  decodeUtf8Lossy,
  errorMessageOfCore,
  failCore,
  fromEntries,
  isJcsObject,
  objectEntries,
  optField,
  parseJcs,
  registeredViewKeyCore,
  relativePosix,
  utf8Bytes,
} from "@capcli/protocol";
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
import type { EntityStampCore } from "./modules.core.js";
import type {
  CellModuleDescriptor,
  ScenarioHarnessArtifacts,
  ScenarioRunOutcome,
  StagedCellModuleEntry,
  StagedScenarioFile,
} from "./verify.types.js";

export const CELL_BOOTSTRAP = `import { canonicalizeJcs, parseJcs } from "@capcli/protocol";
const request = parseJcs(await Bun.file(new URL("./descriptors.request.json", import.meta.url)).text());
const pick = (ns) => {
  if (Object.hasOwn(ns, "default")) return ns.default;
  const found = Object.values(ns).find((v) => typeof v === "object" && v !== null && Object.hasOwn(v, "manifest") && Object.hasOwn(v, "handle") && Object.hasOwn(v, "fixtures"));
  if (found !== undefined) return found;
  if (Object.hasOwn(ns, "manifest") && Object.hasOwn(ns, "handle") && Object.hasOwn(ns, "fixtures"))
    return { manifest: ns.manifest, handle: ns.handle, fixtures: ns.fixtures, upcastState: ns.upcastState, upcastSignal: ns.upcastSignal };
  return undefined;
};
const pickResource = (ns) => (Object.hasOwn(ns, "default") ? ns.default : Object.values(ns).find((v) => typeof v === "object" && v !== null));
const out = { cells: [], resources: [], externalViews: [], errors: {} };
for (const p of request.cells) {
  try {
    const mod = pick(await import(p));
    out.cells.push({ manifest: mod.manifest, fixtures: mod.fixtures, file_path: p });
  } catch (e) {
    out.errors[p] = e instanceof Error ? e.message : String(e);
  }
}
for (const p of request.resources) {
  try {
    const mod = pickResource(await import(p));
    if (mod === undefined || typeof mod !== "object" || mod === null) throw new Error("invalid resource descriptor");
    out.resources.push({ spec: mod, file_path: p });
  } catch (e) {
    out.errors[p] = e instanceof Error ? e.message : String(e);
  }
}
for (const p of request.externalViews) {
  try {
    const mod = pickResource(await import(p));
    if (mod === undefined || typeof mod !== "object" || mod === null) throw new Error("invalid external view descriptor");
    out.externalViews.push({ spec: mod, file_path: p });
  } catch (e) {
    out.errors[p] = e instanceof Error ? e.message : String(e);
  }
}
await Bun.write(Bun.stdout, canonicalizeJcs(out));
`;

const SCENARIO_BOOTSTRAP = `import { openEngineStore } from "@capcli/engine";
import { createScenarioHarness } from "@capcli/governance";
import { canonicalizeJcs, parseJcs } from "@capcli/protocol";
const request = parseJcs(await Bun.file(new URL("./scenarios.request.json", import.meta.url)).text());
const store = openEngineStore(request.snapPath, { kind: "bootstrap" });
const out = [];
for (const s of request.scenarios) {
  try {
    const mod = await import(s.file_path);
    const spec = Object.hasOwn(mod, "default")
      ? mod.default
      : Object.values(mod).find((v) => typeof v === "object" && v !== null && Object.hasOwn(v, "run") && Object.hasOwn(v, "scope_key"));
    const harness = createScenarioHarness(store, request.bundleDir, request.artifacts, spec.scope_key, request.startMs, s.module_id ?? undefined);
    await spec.run(harness);
    await harness.drain();
    out.push({ id: s.id, ok: true, code: "", message: "" });
  } catch (e) {
    const code = e !== null && typeof e === "object" && e.diagnostic !== undefined && typeof e.diagnostic.code === "string"
      ? e.diagnostic.code
      : "E_VERIFY_SCENARIO";
    out.push({ id: s.id, ok: false, code, message: e instanceof Error ? e.message : String(e) });
  }
}
store.close();
await Bun.write(Bun.stdout, canonicalizeJcs({ outcomes: out }));
`;

interface StagedLoadResult {
  readonly rawCells: readonly JcsValue[];
  readonly rawResources: readonly JcsValue[];
  readonly rawExternalViews: readonly JcsValue[];
  readonly errors: Readonly<Record<string, string>>;
}

const parseRawErrors = (raw: JcsValue | undefined): Readonly<Record<string, string>> =>
  isJcsObject(raw) ? fromEntries(objectEntries(raw).flatMap(([path, v]) => (typeof v === "string" ? ([[path, v]] as const) : []))) : {};

export function parseLoadResult(text: string): StagedLoadResult {
  const doc = decodeStruct(
    parseJcs(text),
    {
      cells: { kind: "array", items: { kind: "jcs" }, label: "descriptor loader cells" },
      resources: { kind: "array", items: { kind: "jcs" }, label: "descriptor loader resources" },
      externalViews: { kind: "array", items: { kind: "jcs" }, label: "descriptor loader externalViews" },
      errors: { kind: "object", optional: true },
    },
    { label: "descriptor loader output", code: DiagCode.E_VERIFY_COMPILE, culprit: "cell" },
  );
  return { rawCells: doc.cells, rawResources: doc.resources, rawExternalViews: doc.externalViews, errors: parseRawErrors(doc.errors) };
}

export function parseScenarioOutcomes(text: string): readonly ScenarioRunOutcome[] | null {
  let outcomes: readonly JcsValue[];
  try {
    outcomes = decodeStruct(
      parseJcs(text),
      { outcomes: { kind: "array", items: { kind: "jcs" } } },
      { label: "scenario outcomes" },
    ).outcomes;
  } catch {
    return null;
  }
  return outcomes.filter(isJcsObject).map((v) => ({
    id: typeof v["id"] === "string" ? v["id"] : "scenario",
    ok: v["ok"] === true,
    code: typeof v["code"] === "string" && v["code"].length > 0 ? v["code"] : DiagCode.E_VERIFY_SCENARIO,
    message: typeof v["message"] === "string" ? v["message"] : "scenario failure",
  }));
}

const collectSchemaRefs = (node: SchemaNode | null, path = "$"): readonly RegistryRefEdge[] => {
  if (node === null) return [];
  const self = node.meta.ref_cell !== undefined ? [{ path, target_cell: node.meta.ref_cell }] : [];
  if (node.kind === "object") return [...self, ...objectEntries(node.properties).flatMap(([k, v]) => collectSchemaRefs(v, `${path}.${k}`))];
  if (node.kind === "array") return [...self, ...collectSchemaRefs(node.items, `${path}[]`)];
  if (node.kind === "optional" || node.kind === "nullable") return [...self, ...collectSchemaRefs(node.inner, path)];
  return self;
};

export function toRegistryCell(mod: CellModuleDescriptor, stamp?: EntityStampCore): RegistryCellEntry {
  const m = mod.manifest;
  const refs = [
    ...collectSchemaRefs(m.state_schema),
    ...objectEntries(m.messages).flatMap(([msg, spec]) => collectSchemaRefs(spec.schema, `$.${msg}`)),
  ];
  const transitions = fromEntries(
    objectEntries(m.messages).flatMap(([msg, spec]) => (spec.transitions !== undefined ? [[msg, spec.transitions]] : [])),
  );
  const meta = stamp === undefined ? m.meta : { ...(m.meta ?? {}), module: stamp.module };
  return {
    doc: m.doc,
    ...(stamp !== undefined ? { module: stamp.module, visibility: stamp.visibility } : {}),
    ...optField("summary", m.summary),
    ...optField("supersedes", m.supersedes),
    ...(meta !== undefined ? { meta } : {}),
    schema_ver: m.schema_ver,
    concurrency: m.concurrency,
    ...(m.retired ? { retired: true } : {}),
    ...optField("turn_budget_ceiling", m.limits.turn_budget_ceiling),
    required_rights: m.required_rights,
    ...optField("prefetch", m.prefetch),
    indexes: m.indexes,
    refs,
    outbound_edges: [
      ...new Set(
        m.required_rights
          .filter((r) => r.startsWith("emit:") && !r.startsWith("emit:topic."))
          .map((r) => r.slice(5).split(".")[0] ?? "")
          .filter((s) => s.length > 0),
      ),
    ],
    transitions,
    state_schema: m.state_schema,
    messages: m.messages,
    subscribes: m.subscribes,
    fixtures: mod.fixtures.map((f) => ({
      name: f.name,
      golden: f.golden,
      ...optField("schema_ver", f.schema_ver),
      state: f.state,
      message: f.message,
      payload: f.payload,
      ...optField("prefetched", f.prefetched),
      ...optField("taint", f.taint),
      ...optField("ts", f.ts),
      expect_effects: f.expect_effects,
    })),
  };
}

export interface LoadedCellDescriptor extends CellModuleDescriptor {
  readonly file_path: string;
}
const decodeLoadedCellDescriptor = (raw: JcsValue): LoadedCellDescriptor | null => {
  try {
    const decoded = decodeStruct(
      raw,
      {
        file_path: { kind: "string" },
        manifest: { kind: "custom", decode: (value) => decodeCellManifestCore(value) },
        fixtures: { kind: "custom", decode: (value) => decodeCellFixturesCore(value) },
      },
      { label: "staged cell descriptor", code: DiagCode.E_VERIFY_COMPILE, culprit: "cell" },
    );
    return { file_path: decoded.file_path, manifest: decoded.manifest, fixtures: decoded.fixtures };
  } catch {
    return null;
  }
};

type DisplayPath = (filePath: string) => string;

export const parseLoadedCellsCore = (
  rawCells: readonly JcsValue[],
  displayPath: DisplayPath,
): Readonly<Record<string, LoadedCellDescriptor>> => {
  const cells: Record<string, LoadedCellDescriptor> = {};
  for (const raw of rawCells) {
    const descriptor = decodeLoadedCellDescriptor(raw);
    if (descriptor === null) failCore(DiagCode.E_VERIFY_COMPILE, "invalid staged cell descriptor", "cell");
    const id = descriptor.manifest.id;
    const existing = cells[id];
    if (existing !== undefined) {
      failCore(
        DiagCode.E_VERIFY_COMPILE,
        `duplicate cell definition for ${id}: ${displayPath(existing.file_path)} and ${displayPath(descriptor.file_path)}`,
        "cell",
      );
    }
    cells[id] = descriptor;
  }
  return cells;
};

export type ResourceSpecDecoder = (raw: unknown) => ResourceSpec;

interface LoadedResourceDescriptor {
  readonly spec: ResourceSpec;
  readonly file_path: string;
}

const decodeLoadedResource = (raw: JcsValue, decodeResource: ResourceSpecDecoder): LoadedResourceDescriptor | null => {
  try {
    const decoded = decodeStruct(raw, { file_path: { kind: "string" }, spec: { kind: "jcs" } }, { label: "staged resource descriptor" });
    return { spec: decodeResource(decoded.spec), file_path: decoded.file_path };
  } catch {
    return null;
  }
};

interface LoadedOwnedCore {
  readonly owners: Readonly<Record<string, string | undefined>>;
  readonly paths: Readonly<Record<string, string>>;
}

export interface LoadedResourcesCore extends LoadedOwnedCore {
  readonly resources: Readonly<Record<string, ResourceSpec>>;
}

export interface LoadedExternalViewsCore extends LoadedOwnedCore {
  readonly externalViews: Readonly<Record<string, ExternalViewSpec>>;
}

export const parseLoadedResourcesCore = (
  rawResources: readonly JcsValue[],
  displayPath: DisplayPath,
  decodeResource: ResourceSpecDecoder,
  ownersByPath: ReadonlyMap<string, string | undefined> = new Map(),
): LoadedResourcesCore => {
  const resources: Record<string, ResourceSpec> = {};
  const owners: Record<string, string | undefined> = {};
  const pathById: Record<string, string> = {};
  for (const raw of rawResources) {
    const descriptor = decodeLoadedResource(raw, decodeResource);
    if (descriptor === null)
      failCore(
        DiagCode.E_VERIFY_COMPILE,
        `invalid staged resource descriptor: ${isJcsObject(raw) && typeof raw["file_path"] === "string" ? displayPath(raw["file_path"]) : "unknown path"}`,
        "cell",
      );
    const existingPath = pathById[descriptor.spec.id];
    if (existingPath !== undefined) {
      failCore(
        DiagCode.E_VERIFY_COMPILE,
        `duplicate resource definition for ${descriptor.spec.id}: ${displayPath(existingPath)} and ${displayPath(descriptor.file_path)}`,
        "cell",
      );
    }
    pathById[descriptor.spec.id] = descriptor.file_path;
    resources[descriptor.spec.id] = descriptor.spec;
    owners[descriptor.spec.id] = ownersByPath.get(descriptor.file_path);
  }
  return { resources, owners, paths: pathById };
};
export const entryPathsForCore = (
  loadedCells: Readonly<Record<string, LoadedCellDescriptor>>,
  bundleCellIds: ReadonlySet<string> | undefined,
): Record<string, string> => {
  const entryPaths: Record<string, string> = {};
  for (const [id, descriptor] of objectEntries(loadedCells)) {
    if (bundleCellIds === undefined || bundleCellIds.has(id)) entryPaths[id] = descriptor.file_path;
  }
  return entryPaths;
};
export const buildCellModulesCore = (
  loadedCells: Readonly<Record<string, LoadedCellDescriptor>>,
  bundleCellIds: ReadonlySet<string> | undefined,
  sourceTextByPath: ReadonlyMap<string, string>,
  bundled: Readonly<Record<string, Uint8Array>>,
  stampsByCellId: ReadonlyMap<string, EntityStampCore | undefined> = new Map(),
): { readonly cellModules: Record<string, StagedCellModuleEntry>; readonly registryCells: Record<string, RegistryCellEntry> } => {
  const cellModules: Record<string, StagedCellModuleEntry> = {};
  const registryCells: Record<string, RegistryCellEntry> = {};
  for (const [id, descriptor] of objectEntries(loadedCells)) {
    const module = { manifest: descriptor.manifest, fixtures: descriptor.fixtures };
    registryCells[id] = toRegistryCell(module, stampsByCellId.get(id));
    if (bundleCellIds !== undefined && !bundleCellIds.has(id)) continue;
    cellModules[id] = {
      file_path: descriptor.file_path,
      source_text: sourceTextByPath.get(descriptor.file_path) ?? "",
      workerJsBytes: bundled[id] ?? new Uint8Array(),
      module,
    };
  }
  return { cellModules, registryCells };
};

export const parseLoadedExternalViewsCore = (
  rawExternalViews: readonly JcsValue[],
  displayPath: DisplayPath,
  ownersByPath: ReadonlyMap<string, string | undefined> = new Map(),
): LoadedExternalViewsCore => {
  const externalViews: Record<string, ExternalViewSpec> = {};
  const owners: Record<string, string | undefined> = {};
  const pathByKey: Record<string, string> = {};
  for (const raw of rawExternalViews) {
    let decoded: { readonly file_path: string; readonly spec: JcsValue };
    try {
      decoded = decodeStruct(raw, { file_path: { kind: "string" }, spec: { kind: "jcs" } }, { label: "staged external view descriptor" });
    } catch {
      failCore(DiagCode.E_VERIFY_VIEW, "invalid staged external view descriptor", "cell");
    }
    const filePath = decoded.file_path;
    let spec: ExternalViewSpec;
    try {
      spec = decodeExternalViewSpecCore(decoded.spec);
    } catch (err) {
      failCore(DiagCode.E_VERIFY_VIEW, `${displayPath(filePath)}: ${errorMessageOfCore(err)}`, "cell");
    }
    const key = registeredViewKeyCore(spec.provider, spec.view);
    const existingPath = pathByKey[key];
    if (existingPath !== undefined)
      failCore(
        DiagCode.E_VERIFY_VIEW,
        `duplicate external view definition for ${key}: ${displayPath(existingPath)} and ${displayPath(filePath)}`,
        "cell",
      );
    pathByKey[key] = filePath;
    externalViews[key] = spec;
    owners[key] = ownersByPath.get(filePath);
  }
  return { externalViews, owners, paths: pathByKey };
};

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
    ...optField("PATH", path),
    ...(currentPlatform() === "win32" ? { TEMP: home, TMP: home, USERPROFILE: home, ...optField("SystemRoot", systemRoot) } : {}),
  };
};

const assertLoaderSandboxPolicy = (): void => {
  if (resolveWorkerSandboxMode(undefined, undefined) === "required")
    failCore(
      DiagCode.E_SANDBOX_UNAVAILABLE,
      "descriptor/scenario loader sandbox required but unavailable; refusing unsandboxed staged-code execution in prod",
      "engine",
    );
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
    failCore(
      DiagCode.E_VERIFY_COMPILE,
      `staged module loader exited ${outcome.code}: ${decodeUtf8Lossy(outcome.stderr).slice(0, 2000)}`,
      "cell",
    );
  try {
    return parseLoadResult(decodeUtf8Lossy(outcome.stdout));
  } catch {
    failCore(
      DiagCode.E_VERIFY_COMPILE,
      `descriptor loader output invalid: stdout=${decodeUtf8Lossy(outcome.stdout).slice(0, 500)} stderr=${decodeUtf8Lossy(outcome.stderr).slice(0, 1500)}`,
      "cell",
    );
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
        failCore(DiagCode.E_VERIFY_COMPILE, `bundle failed for ${id}: ${decodeUtf8Lossy(res.stderr).slice(0, 2000)}`, "cell");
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
