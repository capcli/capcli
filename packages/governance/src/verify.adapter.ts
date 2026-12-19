import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { parseRegistryJson } from "@capcli/engine";
import {
  type BuiltCellModule,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  type JcsObject,
  type RegistryCellEntry,
  type RegistryRefEdge,
  type ResourceSpec,
  type ScenarioSpec,
  type SchemaNode,
  type SourceArchive,
  type StagedBundleArtifact,
  type SystemManifest,
  type VaultRef,
  assertSafeRelativePath,
  createCapcliError,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import { cmpStr } from "./contracts.core";
import type { ExtractedBundleArtifacts, StagedCellModuleEntry, StagedSourceTexts } from "./verify.types";

const BUNDLE_SHA_RE = /^[a-f0-9]{12,64}$/;
const SAFE_LABEL_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const STAGE_PREFIX = `${tmpdir()}${sep}capcli-verify-`;
const req = createRequire(import.meta.url);

export const nowMsGovAdapter = (): number => Date.now();
export const resolveTsLibDirAdapter = (): string => dirname(req.resolve("typescript/lib/lib.d.ts"));

const atomicWriteText = (dest: string, content: string): void => {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}-${crypto.randomUUID()}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, dest);
};

const walkFiles = (root: string, dir = root): readonly string[] => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort(cmpStr)
    .flatMap((name) => {
      if (name === "node_modules" || name === ".git") return [];
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) return [];
      return st.isDirectory() ? walkFiles(root, full) : [relative(root, full).split(sep).join("/")];
    });
};

function countCodeLoc(text: string): number {
  let inBlock = false;
  return text.split("\n").filter((line) => {
    const t = line.trim();
    if (inBlock) {
      if (t.includes("*/")) inBlock = false;
      return false;
    }
    if (t.length === 0 || t.startsWith("//")) return false;
    if (t.startsWith("/*")) {
      if (!t.includes("*/")) inBlock = true;
      return false;
    }
    return true;
  }).length;
}

const posNum = (obj: JcsObject, key: string, fallback: number): number =>
  typeof obj[key] === "number" && Number.isFinite(obj[key]) && obj[key] > 0 ? obj[key] : fallback;
const posInt = (obj: JcsObject, key: string, fallback: number): number =>
  typeof obj[key] === "number" && Number.isInteger(obj[key]) && obj[key] > 0 ? obj[key] : fallback;

function parseSystemManifest(raw: string | null): SystemManifest {
  if (raw === null) return { capcli_version: "1.0.0", limits: DEFAULT_SYSTEM_LIMITS, blobs: DEFAULT_SYSTEM_BLOBS };
  const doc = parseJcs(raw);
  if (!isJcsObject(doc)) throw createCapcliError("E_CONTRACT_VIOLATION", "system.manifest must be JSON object", "caller");
  const l = isJcsObject(doc["limits"]) ? doc["limits"] : {};
  const b = isJcsObject(doc["blobs"]) ? doc["blobs"] : {};
  const mimeRaw = b["allowed_mime"];
  const allowedMime = Array.isArray(mimeRaw)
    ? mimeRaw.filter((m): m is string => typeof m === "string" && m.length > 0)
    : DEFAULT_SYSTEM_BLOBS.allowed_mime;
  return {
    capcli_version: typeof doc["capcli_version"] === "string" ? doc["capcli_version"] : "1.0.0",
    limits: {
      timeout_ms: posNum(l, "timeout_ms", DEFAULT_SYSTEM_LIMITS.timeout_ms),
      lease_ttl_ms: posNum(l, "lease_ttl_ms", DEFAULT_SYSTEM_LIMITS.lease_ttl_ms),
      max_attempts: posInt(l, "max_attempts", DEFAULT_SYSTEM_LIMITS.max_attempts),
      max_prefetch_bytes: posNum(l, "max_prefetch_bytes", DEFAULT_SYSTEM_LIMITS.max_prefetch_bytes),
      max_call_egress_bytes: posNum(l, "max_call_egress_bytes", DEFAULT_SYSTEM_LIMITS.max_call_egress_bytes),
      max_indexes: posInt(l, "max_indexes", DEFAULT_SYSTEM_LIMITS.max_indexes),
      max_webhook_payload_bytes: posNum(l, "max_webhook_payload_bytes", DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes),
      dedup_ttl_ms: posNum(l, "dedup_ttl_ms", DEFAULT_SYSTEM_LIMITS.dedup_ttl_ms),
      max_pending_applies: posInt(l, "max_pending_applies", DEFAULT_SYSTEM_LIMITS.max_pending_applies),
      max_journal_hot_days: posInt(l, "max_journal_hot_days", DEFAULT_SYSTEM_LIMITS.max_journal_hot_days),
    },
    blobs: {
      max_upload_bytes: posNum(b, "max_upload_bytes", DEFAULT_SYSTEM_BLOBS.max_upload_bytes),
      allowed_mime: allowedMime,
      strict_blob_isolation:
        typeof b["strict_blob_isolation"] === "boolean" ? b["strict_blob_isolation"] : DEFAULT_SYSTEM_BLOBS.strict_blob_isolation,
    },
  };
}

export function stageSourceArchiveAdapter(archive: SourceArchive): string {
  const dir = mkdtempSync(STAGE_PREFIX);
  for (const entry of archive.entries) {
    const clean = assertSafeRelativePath(entry.path);
    const dest = join(dir, clean);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, entry.bytes, { flag: "wx" });
  }
  return dir;
}

export function cleanupStagingDirAdapter(stagingDir: string): void {
  if (!stagingDir.startsWith(STAGE_PREFIX))
    throw createCapcliError("E_CONTRACT_VIOLATION", `refusing cleanup outside staging root: ${stagingDir}`, "engine");
  rmSync(stagingDir, { recursive: true, force: true });
}

export const readDirectoryTsFilesAdapter = (dirPath: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    walkFiles(dirPath)
      .filter((p) => p.endsWith(".ts") || p.endsWith(".d.ts"))
      .map((p) => [p, readFileSync(join(dirPath, p), "utf8")]),
  );

export const readTsLibFilesAdapter = (tsLibDir: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    readdirSync(tsLibDir)
      .filter((f) => f.startsWith("lib") && f.endsWith(".d.ts"))
      .sort(cmpStr)
      .map((f) => [f, readFileSync(join(tsLibDir, f), "utf8")]),
  );

export function readStagedSourceTextsAdapter(stagingDir: string, sliceCell?: string): StagedSourceTexts {
  const manifestPath = join(stagingDir, "system.manifest");
  const systemManifest = parseSystemManifest(existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null);
  const files = walkFiles(stagingDir);
  const cellSources: Record<string, { readonly filePath: string; readonly sourceText: string }> = {};
  const resourceSources: Record<string, { readonly filePath: string; readonly sourceText: string }> = {};
  const scenarioSources: Record<string, { readonly filePath: string; readonly sourceText: string }> = {};
  const views: { readonly id: string; readonly sql: string }[] = [];
  const libFileLocs: number[] = [];
  for (const rel of files) {
    const full = join(stagingDir, rel);
    const text = readFileSync(full, "utf8");
    if (rel.startsWith("lib/") && rel.endsWith(".ts")) libFileLocs.push(countCodeLoc(text));
    else if (rel.startsWith("cells/") && rel.endsWith(".ts")) {
      const id = rel.slice(6, -3);
      if (sliceCell === undefined || sliceCell.length === 0 || id === sliceCell) cellSources[id] = { filePath: full, sourceText: text };
    } else if (rel.startsWith("resources/") && rel.endsWith(".ts"))
      resourceSources[rel.slice(10, -3)] = { filePath: full, sourceText: text };
    else if (rel.startsWith("scenarios/") && rel.endsWith(".ts")) scenarioSources[rel.slice(10, -3)] = { filePath: full, sourceText: text };
    else if (rel.startsWith("views/") && rel.endsWith(".sql")) views.push({ id: rel.slice(6, -4), sql: text });
  }
  return { systemManifest, libFileLocs, cellSources, resourceSources, scenarioSources, views };
}

export function bundleCellWorkersAdapter(entryPaths: Readonly<Record<string, string>>): Readonly<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  for (const [id, entryPath] of Object.entries(entryPaths).sort(([a], [b]) => cmpStr(a, b))) {
    if (!SAFE_LABEL_RE.test(id)) throw createCapcliError("E_VERIFY_COMPILE", `invalid cell id ${id}`, "cell");
    const wrapper = join(dirname(entryPath), `.__worker_${id}.ts`);
    writeFileSync(
      wrapper,
      `import { runWorkerEntrypoint } from "@capcli/sdk";\nimport * as ns from ${JSON.stringify(`./${relative(dirname(entryPath), entryPath)}`)};\nconst mod = "default" in ns ? ns.default : Object.values(ns).find((v) => typeof v === "object" && v !== null && "manifest" in v && "handle" in v && "fixtures" in v);\nvoid runWorkerEntrypoint(mod);\n`,
      "utf8",
    );
    try {
      const res = Bun.spawnSync(["bun", "build", "--target=bun", "--minify", "--format=esm", wrapper]);
      if (res.exitCode !== 0)
        throw createCapcliError("E_VERIFY_COMPILE", `bundle failed for ${id}: ${new TextDecoder().decode(res.stderr)}`, "cell");
      out[id] = new Uint8Array(res.stdout);
    } finally {
      if (existsSync(wrapper)) unlinkSync(wrapper);
    }
  }
  return out;
}

const collectSchemaRefs = (node: SchemaNode | null, path = "$"): readonly RegistryRefEdge[] => {
  if (node === null) return [];
  const self = node.meta.refCell !== undefined ? [{ path, target_cell: node.meta.refCell }] : [];
  if (node.kind === "object")
    return [...self, ...Object.entries(node.properties).flatMap(([k, v]) => collectSchemaRefs(v, `${path}.${k}`))];
  if (node.kind === "array") return [...self, ...collectSchemaRefs(node.items, `${path}[]`)];
  if (node.kind === "optional" || node.kind === "nullable") return [...self, ...collectSchemaRefs(node.inner, path)];
  return self;
};

function toRegistryCell(mod: BuiltCellModule): RegistryCellEntry {
  const m = mod.manifest;
  const concurrency = m.concurrency.mode === "partitioned" ? `partitioned:${m.concurrency.partition_by}` : m.concurrency.mode;
  const lifecycle = m.lifecycle.mode === "ephemeral" ? `ephemeral:${m.lifecycle.ttl_ms}` : "permanent";
  const refs = [
    ...collectSchemaRefs(m.state_schema),
    ...Object.entries(m.messages).flatMap(([msg, spec]) => collectSchemaRefs(spec.schema, `$.${msg}`)),
  ];
  const transitions = Object.fromEntries(
    Object.entries(m.messages).flatMap(([msg, spec]) => (spec.transitions !== undefined ? [[msg, spec.transitions]] : [])),
  );
  return {
    doc: m.doc,
    ...(m.summary !== undefined ? { summary: m.summary } : {}),
    ...(m.supersedes !== undefined ? { supersedes: m.supersedes } : {}),
    schema_ver: m.schema_ver,
    concurrency,
    lifecycle,
    ...(m.retired ? { retired: true } : {}),
    required_rights: m.required_rights,
    ...(m.prefetch !== undefined ? { prefetch: m.prefetch } : {}),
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
      ...(f.schemaVer !== undefined ? { schema_ver: f.schemaVer } : {}),
      state: f.state,
      message: f.message,
      payload: f.payload,
      ...(f.prefetched !== undefined ? { prefetched: f.prefetched } : {}),
      ...(f.taint !== undefined ? { taint: f.taint } : {}),
      ...(f.ts !== undefined ? { ts: f.ts } : {}),
      expect_effects: f.expectEffects,
    })),
  };
}

const loadDefaultExport = <T extends object>(filePath: string, stagingDir: string, check: (val: object) => val is T, label: string): T => {
  try {
    const mod = req(filePath);
    const exp =
      typeof mod === "object" && mod !== null && "default" in mod
        ? mod.default
        : typeof mod === "object" && mod !== null
          ? Object.values(mod).find((v) => typeof v === "object" && v !== null && check(v))
          : undefined;
    if (typeof exp !== "object" || exp === null || !check(exp))
      throw createCapcliError("E_VERIFY_COMPILE", `${filePath} invalid ${label} export`, "cell");
    return exp;
  } catch (err) {
    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
    throw createCapcliError("E_VERIFY_COMPILE", `failed loading ${filePath}: ${err instanceof Error ? err.message : String(err)}`, "cell");
  } finally {
    for (const key of Object.keys(req.cache)) if (key.startsWith(stagingDir)) delete req.cache[key];
  }
};

export function loadStagedExportsAdapter(
  stagingDir: string,
  sources: StagedSourceTexts,
): Omit<ExtractedBundleArtifacts, "cellModules"> & {
  readonly rawCellModules: Readonly<Record<string, Omit<StagedCellModuleEntry, "workerJsBytes">>>;
} {
  const rawCellModules: Record<string, Omit<StagedCellModuleEntry, "workerJsBytes">> = {};
  const registryCells: Record<string, RegistryCellEntry> = {};
  for (const [, src] of Object.entries(sources.cellSources).sort(([a], [b]) => cmpStr(a, b))) {
    const module = loadDefaultExport(
      src.filePath,
      stagingDir,
      (o): o is BuiltCellModule => "manifest" in o && "handle" in o && "fixtures" in o,
      "cell",
    );
    if (module.manifest.id in rawCellModules)
      throw createCapcliError("E_VERIFY_COMPILE", `duplicate cell id ${module.manifest.id}`, "cell");
    rawCellModules[module.manifest.id] = { filePath: src.filePath, sourceText: src.sourceText, module };
    registryCells[module.manifest.id] = toRegistryCell(module);
  }
  const resources: Record<string, ResourceSpec> = {};
  for (const [, src] of Object.entries(sources.resourceSources).sort(([a], [b]) => cmpStr(a, b))) {
    const spec = loadDefaultExport(
      src.filePath,
      stagingDir,
      (o): o is ResourceSpec => "id" in o && "http" in o && "operations" in o && "vault_refs" in o,
      "resource",
    );
    if (spec.id in resources) throw createCapcliError("E_VERIFY_COMPILE", `duplicate resource id ${spec.id}`, "cell");
    resources[spec.id] = spec;
  }
  const seenScenarios = new Set<string>();
  const scenarios: ScenarioSpec[] = Object.values(sources.scenarioSources).map((src) => {
    const spec = loadDefaultExport(
      src.filePath,
      stagingDir,
      (o): o is ScenarioSpec => "id" in o && "scopeKey" in o && "run" in o,
      "scenario",
    );
    if (seenScenarios.has(spec.id)) throw createCapcliError("E_VERIFY_COMPILE", `duplicate scenario id ${spec.id}`, "cell");
    seenScenarios.add(spec.id);
    return spec;
  });
  const views = Object.fromEntries(sources.views.map((v) => [v.id, v]));
  return {
    systemManifest: sources.systemManifest,
    libFileLocs: sources.libFileLocs,
    rawCellModules,
    registryCells,
    views,
    resources,
    scenarios,
  };
}

export function materializeBundleDirAdapter(bundlesDir: string, staged: StagedBundleArtifact): void {
  if (!BUNDLE_SHA_RE.test(staged.bundle_sha256))
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid bundle sha ${staged.bundle_sha256}`, "engine");
  const finalDir = join(bundlesDir, staged.bundle_sha256);
  if (existsSync(finalDir)) return;
  mkdirSync(bundlesDir, { recursive: true });
  const tmpDir = join(bundlesDir, `.${staged.bundle_sha256}.tmp-${process.pid}-${crypto.randomUUID()}`);
  mkdirSync(tmpDir, { recursive: true });
  try {
    writeFileSync(join(tmpDir, "registry.json"), JSON.stringify(staged.registry), "utf8");
    writeFileSync(join(tmpDir, "contracts.d.ts"), staged.contracts_dts, "utf8");
    writeFileSync(join(tmpDir, "vault_refs.json"), JSON.stringify(staged.vault_refs), "utf8");
    for (const [rel, bytes] of Object.entries(staged.cell_js_files)) {
      const dest = join(tmpDir, assertSafeRelativePath(rel));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
    }
    try {
      renameSync(tmpDir, finalDir);
    } catch {
      if (!existsSync(finalDir)) throw createCapcliError("E_IO_UPSTREAM", `failed publishing bundle ${staged.bundle_sha256}`, "engine");
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

export function readStagedBundleDirAdapter(bundlesDir: string, bundleSha: string): StagedBundleArtifact {
  if (!BUNDLE_SHA_RE.test(bundleSha)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid bundle sha ${bundleSha}`, "caller");
  const dir = join(bundlesDir, bundleSha);
  const regPath = join(dir, "registry.json");
  const dtsPath = join(dir, "contracts.d.ts");
  if (!existsSync(dir) || lstatSync(dir).isSymbolicLink() || !existsSync(regPath) || !existsSync(dtsPath)) {
    throw createCapcliError("E_NEEDS_INPUT", `staged bundle ${bundleSha} incomplete or missing`, "caller");
  }
  const registry = parseRegistryJson(readFileSync(regPath, "utf8"));
  if (registry.bundle_sha256 !== bundleSha && !registry.bundle_sha256.startsWith(bundleSha))
    throw createCapcliError("E_SCHEMA_DRIFT", `bundle sha mismatch for ${bundleSha}`, "engine");
  const contractsDts = readFileSync(dtsPath, "utf8");
  const rawRefs = existsSync(join(dir, "vault_refs.json")) ? parseJcs(readFileSync(join(dir, "vault_refs.json"), "utf8")) : [];
  const vaultRefs: VaultRef[] = Array.isArray(rawRefs)
    ? rawRefs.flatMap((x): VaultRef[] => (typeof x === "string" && x.startsWith("vault://") ? [`vault://${x.slice(8)}`] : []))
    : [];
  const files = Object.fromEntries(
    walkFiles(dir)
      .filter((p) => (p.startsWith("cells/") && p.endsWith(".js")) || (p.startsWith("views/") && p.endsWith(".sql")))
      .map((p) => [p, new Uint8Array(readFileSync(join(dir, p)))]),
  );
  return {
    bundle_sha256: registry.bundle_sha256,
    bundle_dir: dir,
    registry,
    contracts_dts: contractsDts,
    cell_js_files: files,
    vault_refs: vaultRefs,
  };
}

export const writeContractsDtsAdapter = (destFile: string, contractsDts: string): void => atomicWriteText(destFile, contractsDts);

export const promotePublicSdkContractsAdapter = (bundlesDir: string, contractsDts: string): void =>
  atomicWriteText(join(dirname(bundlesDir), "sdk", "contracts.d.ts"), contractsDts);

export function cloneSnapshotFileAdapter(srcPath: string, destDir: string, label: string): string {
  if (!SAFE_LABEL_RE.test(label)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid snapshot label ${label}`, "engine");
  mkdirSync(destDir, { recursive: true });
  const dest = join(destDir, `${label}.db`);
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(`${dest}${suffix}`)) unlinkSync(`${dest}${suffix}`);
  copyFileSync(srcPath, dest);
  return dest;
}
