import { type ModuleDigestEntry, computeModuleDigestCore } from "@capcli/governance";
import {
  ARCHIVE_LIMITS,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  ENTITY_ID_RE,
  FROZEN_LIMITS,
  INIT_PROFILES,
  type InitCommandOptions,
  type InitTemplateManifest,
  type JcsValue,
  type ModuleManifestEntry,
  type RuntimeEnv,
  SKILL_MD_FILE,
  SYSTEM_MANIFEST_VERSION,
  type ScaffoldTargetKind,
  type ServerConfig,
  type VerbResult,
  contractFail,
  decodeUtf8,
  isJcsObject,
  isModuleIdQualifiedCore,
  isModuleSourcePath,
  parseJcs,
  parseSystemManifest,
  parseTemplateManifestCore,
  pickOneOf,
  suggestionSuffix,
} from "@capcli/protocol";
import {
  fileExists,
  isAbsolutePath,
  joinPath,
  lstat,
  readConfinedBytes,
  resolvePath,
  sha256Bytes,
  writeConfinedFile,
} from "@capcli/runtime";
import { assertSurfaceAssetsIntegrity, embeddedAssetsDir } from "./assets.wire.js";
import { toJcsObjectCore, verbOk } from "./policy.core.js";
import type { SurfaceContext } from "./surface.types.js";

interface TemplateFileDigest {
  readonly sha256: string;
  readonly bytes: number;
}

interface PlannedTemplateFile {
  readonly source: string;
  readonly dest: "workspace" | "state";
  readonly destRel: string;
  readonly sha256: string;
  readonly bytes: number;
}

interface InitTemplatePlanCore {
  readonly manifest: InitTemplateManifest;
  readonly files: readonly PlannedTemplateFile[];
  readonly servers: readonly ServerConfig[];
  readonly viewProviders: readonly string[];
  readonly totalBytes: number;
}

const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

export function assertLocalTemplateDirCore(template: string): string {
  if (template.length === 0) return contractFail("--template requires a local directory path");
  if (template.startsWith("//") || /^[^/\\]+@[^/\\]+:/.test(template) || (URL_SCHEME_RE.test(template) && !WINDOWS_DRIVE_RE.test(template)))
    return contractFail(`--template accepts a local directory only, never a URL: ${JSON.stringify(template)}`);
  return template;
}

const INIT_OWNED_WORKSPACE_FILES: readonly string[] = [".capcli-root", "tsconfig.json", SKILL_MD_FILE, "instance.json"];

export function classifyTemplateFileCore(rel: string): "workspace" | "state" {
  if (rel === "capcli-template.json") return contractFail("template manifest files must not list capcli-template.json");
  if (rel.startsWith("private/extensions/")) {
    const rest = rel.slice("private/extensions/".length);
    const slash = rest.indexOf("/");
    const id = slash === -1 ? rest : rest.slice(0, slash);
    if (slash === -1 || slash === rest.length - 1 || !ENTITY_ID_RE.test(id))
      return contractFail(`template extension payload must live under private/extensions/<id>/: ${JSON.stringify(rel)}`);
    return "state";
  }
  if (rel === "private" || rel.startsWith("private/") || rel === ".capcli" || rel.startsWith(".capcli/"))
    return contractFail(
      `template file ${JSON.stringify(rel)} targets init-owned state; extension payloads live under private/extensions/<id>/`,
    );
  if (INIT_OWNED_WORKSPACE_FILES.includes(rel))
    return contractFail(`template file ${JSON.stringify(rel)} is written by capcli init and must not be declared in files`);
  return "workspace";
}

function planServersCore(manifest: InitTemplateManifest, digests: ReadonlyMap<string, TemplateFileDigest>): readonly ServerConfig[] {
  return (manifest.servers ?? []).map((spec) => {
    const digest = digests.get(spec.bin);
    if (digest === undefined)
      return contractFail(
        `template server ${JSON.stringify(spec.id)} bin ${JSON.stringify(spec.bin)} is not declared in files; declare the private/extensions/${spec.id}/ payload in files`,
      );
    if (spec.bin_sha256 !== undefined && spec.bin_sha256 !== digest.sha256)
      return contractFail(
        `template server ${JSON.stringify(spec.id)} bin_sha256 mismatch for ${JSON.stringify(spec.bin)}: manifest ${spec.bin_sha256}, copied bytes ${digest.sha256}`,
      );
    return {
      id: spec.id,
      kind: spec.kind,
      bin: spec.bin,
      bin_sha256: digest.sha256,
      data_dir: `private/servers/${spec.id}`,
      read_after_write: spec.read_after_write,
      max_restart_attempts: spec.max_restart_attempts,
      ...(spec.max_mem_mb !== undefined ? { max_mem_mb: spec.max_mem_mb } : {}),
      ...(spec.env !== undefined ? { env: spec.env } : {}),
    };
  });
}

export function planInitTemplateCore(
  manifest: InitTemplateManifest,
  digests: ReadonlyMap<string, TemplateFileDigest>,
): InitTemplatePlanCore {
  if (manifest.files.length > ARCHIVE_LIMITS.MAX_FILES)
    return contractFail(`template declares ${manifest.files.length} files, ceiling is ${ARCHIVE_LIMITS.MAX_FILES}`);
  const files = manifest.files.map((source): PlannedTemplateFile => {
    const digest = digests.get(source);
    if (digest === undefined) return contractFail(`template file ${JSON.stringify(source)} is missing from the template directory`);
    const declared = manifest.files_sha256?.[source];
    if (declared !== undefined && declared !== digest.sha256)
      return contractFail(
        `template file ${JSON.stringify(source)} files_sha256 mismatch: manifest ${declared}, copied bytes ${digest.sha256}`,
      );
    return { source, dest: classifyTemplateFileCore(source), destRel: source, sha256: digest.sha256, bytes: digest.bytes };
  });
  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  if (totalBytes > ARCHIVE_LIMITS.MAX_BYTES)
    return contractFail(`template payload is ${totalBytes} bytes, ceiling is ${ARCHIVE_LIMITS.MAX_BYTES}`);
  return { manifest, files, servers: planServersCore(manifest, digests), viewProviders: [...(manifest.view_providers ?? [])], totalBytes };
}

export function mergeSystemManifestCore(baseText: string | null, viewProviders: readonly string[]): string {
  const parsed = parseSystemManifest(baseText);
  const merged = [...new Set([...(parsed.view_providers ?? []), ...viewProviders])].sort();
  const doc: Record<string, unknown> =
    baseText === null
      ? { capcli_version: parsed.capcli_version, limits: parsed.limits, blobs: parsed.blobs }
      : (() => {
          const raw = parseJcs(baseText);
          if (!isJcsObject(raw)) return contractFail("template system.manifest must be a JSON object");
          return { ...raw };
        })();
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(doc)) if (key !== "view_providers") out[key] = value;
  if (merged.length > 0) out["view_providers"] = merged;
  return `${JSON.stringify(out, null, 2)}\n`;
}

function scanTemplateModulePayload(
  modules: readonly ModuleManifestEntry[],
  declared: ReadonlySet<string>,
  payload: ReadonlyMap<string, Uint8Array>,
): ReadonlyMap<string, ModuleDigestEntry[]> {
  const entriesByModule = new Map<string, ModuleDigestEntry[]>(modules.map((entry) => [entry.id, []]));
  for (const [path, bytes] of payload) {
    const segments = path.split("/");
    if (segments[0] !== "modules") continue;
    const moduleId = segments[1];
    if (moduleId === undefined || segments.length < 3 || !declared.has(moduleId))
      contractFail(`template module file ${JSON.stringify(path)} belongs to undeclared module ${JSON.stringify(moduleId ?? "")}`);
    const inner = segments.slice(2).join("/");
    if (segments[2] === "modules" || segments.includes("private"))
      contractFail(`template module file ${JSON.stringify(path)} must not nest modules/ or use private/ paths`);
    const head = segments[2] ?? "";
    const isSource = isModuleSourcePath(path);
    const isExcluded = head === "extensions" || inner === "tsconfig.json" || inner === "contracts.d.ts";
    if (!isSource && !isExcluded)
      contractFail(`template module file ${JSON.stringify(path)} is outside module source, extensions/, tsconfig.json, and contracts.d.ts`);
    if (isSource) entriesByModule.get(moduleId)?.push({ rel_path: inner, bytes });
  }
  return entriesByModule;
}

function assertTemplateModuleDigests(
  modules: readonly ModuleManifestEntry[],
  entriesByModule: ReadonlyMap<string, ModuleDigestEntry[]>,
): void {
  for (const entry of modules) {
    const digest = computeModuleDigestCore(entriesByModule.get(entry.id) ?? []);
    if (digest !== entry.sha256)
      contractFail(
        `template module ${JSON.stringify(entry.id)} sha256 mismatch: system.manifest ${entry.sha256}, canonical digest ${digest}`,
      );
  }
}

function assertTemplateProviderId(kind: string, id: string, declared: ReadonlySet<string>, exportedProviders: ReadonlySet<string>): void {
  if (isModuleIdQualifiedCore(id)) {
    const owner = id.slice(0, id.indexOf("__"));
    if (!declared.has(owner)) contractFail(`template ${kind} ${JSON.stringify(id)} names undeclared module ${JSON.stringify(owner)}`);
    return;
  }
  const qualified = [...exportedProviders].find((provider) => provider.slice(provider.indexOf("__") + 2) === id);
  if (qualified !== undefined)
    contractFail(`template ${kind} ${JSON.stringify(id)} must use module-qualified provider id ${JSON.stringify(qualified)}`);
}

export function assertTemplateModulesCore(input: {
  readonly systemManifestText: string;
  readonly payload: ReadonlyMap<string, Uint8Array>;
  readonly servers: readonly ServerConfig[];
  readonly viewProviders: readonly string[];
}): void {
  const rawManifest = parseJcs(input.systemManifestText);
  if (isJcsObject(rawManifest) && Object.hasOwn(rawManifest, "servers"))
    contractFail("template extension servers install into instance.json.servers only, never system.manifest");
  const manifest = parseSystemManifest(input.systemManifestText);
  const modules = manifest.modules ?? [];
  const declared = new Set(modules.map((entry) => entry.id));
  assertTemplateModuleDigests(modules, scanTemplateModulePayload(modules, declared, input.payload));
  const exportedProviders = new Set(
    modules.flatMap((entry) => entry.exports.external_views.map((externalId) => externalId.split(".")[0] ?? "")),
  );
  const mergedProviders = new Set([...(manifest.view_providers ?? []), ...input.viewProviders]);
  for (const provider of exportedProviders) {
    if (!mergedProviders.has(provider))
      contractFail(`template module external provider ${JSON.stringify(provider)} must be listed in system.manifest view_providers`);
  }
  for (const server of input.servers) assertTemplateProviderId("extension server", server.id, declared, exportedProviders);
  for (const provider of mergedProviders) assertTemplateProviderId("view provider", provider, declared, exportedProviders);
}

export interface InitTemplatePlan extends InitTemplatePlanCore {
  readonly sourceLabel: string;
  readonly systemManifestText: string;
  readonly payload: ReadonlyMap<string, Uint8Array>;
  readonly executable: ReadonlySet<string>;
}

function assertTemplateRoot(templateDir: string, label: string): void {
  if (!fileExists(templateDir)) contractFail(`template directory not found: ${label}`);
  const stat = lstat(templateDir);
  if (stat.isSymbolicLink) contractFail(`template directory is a symlink: ${label}`);
  if (!stat.isDirectory) contractFail(`template path is not a directory: ${label}`);
}

function assertConfinedRegularFile(templateDir: string, rel: string): { readonly size: number; readonly executable: boolean } {
  const parts = rel.split("/");
  let current = templateDir;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === undefined || part.length === 0 || part === "." || part === "..")
      contractFail(`template file path escapes the template directory: ${JSON.stringify(rel)}`);
    current = joinPath(current, part);
    if (!fileExists(current)) contractFail(`template file ${JSON.stringify(rel)} is missing from the template directory`);
    const stat = lstat(current);
    if (stat.isSymbolicLink)
      contractFail(`template file ${JSON.stringify(rel)} traverses a symlink at ${JSON.stringify(parts.slice(0, i + 1).join("/"))}`);
    if (i < parts.length - 1 && !stat.isDirectory)
      contractFail(`template file ${JSON.stringify(rel)} traverses a non-directory at ${JSON.stringify(parts.slice(0, i + 1).join("/"))}`);
    if (i === parts.length - 1) {
      if (!stat.isFile) contractFail(`template file ${JSON.stringify(rel)} is not a regular file`);
      return { size: stat.size, executable: (stat.mode & 0o111) !== 0 };
    }
  }
  return contractFail(`template file path escapes the template directory: ${JSON.stringify(rel)}`);
}

function resolveTemplateDir(ctx: SurfaceContext, options: InitCommandOptions): { readonly dir: string; readonly label: string } {
  if (options.profile !== undefined && options.template !== undefined)
    contractFail("cannot supply both --profile and --template; supply only one");
  if (options.profile !== undefined) {
    const profile = pickOneOf(INIT_PROFILES, options.profile);
    if (profile === undefined)
      contractFail(
        `invalid --profile value ${JSON.stringify(options.profile)}${suggestionSuffix(options.profile, INIT_PROFILES)}; valid values: ${INIT_PROFILES.join("|")}`,
      );
    assertSurfaceAssetsIntegrity();
    return { dir: joinPath(embeddedAssetsDir("profiles"), profile), label: `profile ${profile}` };
  }
  if (options.template !== undefined) {
    const template = assertLocalTemplateDirCore(options.template);
    const dir = isAbsolutePath(template) ? resolvePath(template) : resolvePath(joinPath(ctx.workspaceDir, template));
    return { dir, label: template };
  }
  return contractFail("init template resolution requires --profile or --template");
}

export function resolveInitTemplatePlan(ctx: SurfaceContext, options: InitCommandOptions): InitTemplatePlan {
  if (fileExists(joinPath(ctx.workspaceDir, ".capcli-root")) || fileExists(joinPath(ctx.workspaceDir, "system.manifest")))
    contractFail("workspace already initialized; run capcli init --refresh-surface");
  const { dir, label } = resolveTemplateDir(ctx, options);
  assertTemplateRoot(dir, label);
  assertConfinedRegularFile(dir, "capcli-template.json");
  const manifestBytes = readConfinedBytes(dir, "capcli-template.json", ARCHIVE_LIMITS.MAX_BYTES);
  const manifest = parseTemplateManifestCore(parseJcs(decodeUtf8(manifestBytes)));
  const payload = new Map<string, Uint8Array>();
  const digests = new Map<string, TemplateFileDigest>();
  const executable = new Set<string>();
  let totalBytes = 0;
  for (const rel of manifest.files) {
    const stat = assertConfinedRegularFile(dir, rel);
    totalBytes += stat.size;
    if (totalBytes > ARCHIVE_LIMITS.MAX_BYTES)
      contractFail(`template payload exceeds ${ARCHIVE_LIMITS.MAX_BYTES} bytes at ${JSON.stringify(rel)}`);
    const bytes = readConfinedBytes(dir, rel, ARCHIVE_LIMITS.MAX_BYTES);
    payload.set(rel, bytes);
    digests.set(rel, { sha256: sha256Bytes(bytes), bytes: bytes.length });
    if (stat.executable) executable.add(rel);
  }
  const plan = planInitTemplateCore(manifest, digests);
  const baseManifest = payload.get("system.manifest");
  const systemManifestText = mergeSystemManifestCore(baseManifest === undefined ? null : decodeUtf8(baseManifest), plan.viewProviders);
  assertTemplateModulesCore({ systemManifestText, payload, servers: plan.servers, viewProviders: plan.viewProviders });
  return { ...plan, sourceLabel: label, systemManifestText, payload, executable };
}

export function applyInitTemplatePlan(
  ctx: SurfaceContext,
  plan: InitTemplatePlan,
  track: (path: string) => string,
): readonly PlannedTemplateFile[] {
  const applied: PlannedTemplateFile[] = [];
  for (const file of plan.files) {
    if (file.dest === "workspace" && file.destRel === "system.manifest") continue;
    const bytes = plan.payload.get(file.source);
    if (bytes === undefined) contractFail(`template payload missing for ${JSON.stringify(file.source)}`);
    const root = file.dest === "state" ? ctx.stateDir : ctx.workspaceDir;
    const parts = file.destRel.split("/");
    for (let i = 1; i <= parts.length; i++) track(joinPath(root, ...parts.slice(0, i)));
    writeConfinedFile(root, file.destRel, bytes, {
      mode: plan.executable.has(file.source) ? 0o755 : 0o644,
      dirMode: file.dest === "state" ? 0o700 : 0o755,
    });
    applied.push(file);
  }
  return applied;
}

export function templatePlanData(plan: InitTemplatePlan): Record<string, unknown> {
  return {
    template: plan.manifest.name,
    source: plan.sourceLabel,
    description: plan.manifest.description,
    view_providers: plan.viewProviders,
    files: plan.files.map((file) => ({
      path: file.dest === "state" ? `<stateDir>/${file.destRel}` : file.destRel,
      sha256: file.sha256,
      bytes: file.bytes,
    })),
    servers: plan.servers.map((server) => ({
      id: server.id,
      kind: server.kind,
      bin: server.bin,
      bin_sha256: server.bin_sha256,
      data_dir: server.data_dir,
    })),
  };
}

export function templateDryRunResult(ctx: SurfaceContext, options: InitCommandOptions): VerbResult {
  const plan = resolveInitTemplatePlan(ctx, options);
  return verbOk(
    "init",
    toJcsObjectCore({
      dry_run: true,
      mode: options.profile !== undefined ? "profile" : "template",
      env: options.env ?? "dev",
      ...templatePlanData(plan),
      would_write: [
        ".capcli-root",
        "system.manifest",
        "tsconfig.json",
        ...plan.files
          .filter((file) => file.destRel !== "system.manifest")
          .map((file) => (file.dest === "state" ? `<stateDir>/${file.destRel}` : file.destRel)),
        "<stateDir>/private/instance.json",
      ],
    }),
    options.profile !== undefined ? `capcli init --profile ${options.profile}` : "capcli init --template <dir>",
  );
}

const SDK_SPEC = "@capcli/sdk";
const toJson = (value: Readonly<Record<string, unknown>>): string => `${JSON.stringify(value, null, 2)}\n`;
const idLit = (name: string): string => JSON.stringify(name);

const effectLits = (kinds: readonly string[]): string => kinds.map((k) => `{ kind: ${idLit(k)} }`).join(", ");

const FROM_CORR_RENDERERS: Readonly<Record<ScaffoldTargetKind, (name: string, payload: string, effectKinds: readonly string[]) => string>> =
  {
    fixture: (name, payload, effectKinds) =>
      `export const fixture = { name: ${idLit(name)}, golden: true, state: null, message: "replay", payload: ${payload}, expect_effects: [${effectLits(effectKinds)}] };\n`,
    mock: (name, payload) => `export const mock = { name: ${idLit(name)}, sim_mock: ${payload} };\n`,
    cell: (name, payload, effectKinds) =>
      `import { cell, s } from ${JSON.stringify(SDK_SPEC)};\nconst captured = ${payload};\nexport default cell(${idLit(name)}).doc("Scaffolded from corr").partitioned("id").state(s.object({ id: s.string(), captured: s.string() })).messages({ replay: { schema: s.object({ id: s.string(), captured: s.string() }) } }).handlers({ replay: ({ ctx, payload }) => [ctx.mutate(payload)] }).fixtures((f) => [f.turn({ name: "replay", golden: true, state: null, message: "replay", payload: { id: ${idLit(name)}, captured: JSON.stringify(captured) }, expect_effects: [${effectLits(effectKinds)}] })]).build();\n`,
    scenario: (name, payload) =>
      `import { scenario } from ${JSON.stringify(SDK_SPEC)};\nexport default scenario(${idLit(name)}).scope("tenant_a").run(async (t) => { await t.emit("cell.msg", ${payload}); await t.drain(); });\n`,
  };

const TARGET_RENDERERS: Readonly<Record<"cell" | "view" | "scenario", (name: string) => string>> = {
  cell: (name) =>
    `import { cell, s } from ${JSON.stringify(SDK_SPEC)};\nexport default cell(${idLit(name)}).doc("Starter cell").partitioned("id").state(s.object({ id: s.string() })).messages({ ping: { schema: s.object({ id: s.string() }) } }).handlers({ ping: ({ ctx, payload }) => [ctx.mutate({ id: payload.id })] }).fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { id: "1" }, expect_effects: [{ kind: "Mutate" }] })]).build();\n`,
  view: (name) =>
    `SELECT partition_key, scope_key, status FROM cells WHERE cell_type = '${name.replaceAll("'", "''")}' AND deleted_at IS NULL AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit\n`,
  scenario: (name) =>
    `import { scenario } from ${JSON.stringify(SDK_SPEC)};\nexport default scenario(${idLit(name)}).scope("tenant_a").run((t) => { t.assert(true, "ready"); });\n`,
};

export const renderRootConfig = (instanceId: string, mirrorUri?: string, endpoint?: string): string =>
  toJson({ instance_id: instanceId, ...(mirrorUri ? { mirror: mirrorUri } : {}), ...(endpoint ? { endpoint } : {}) });

export const renderWorkspaceManifest = (): string =>
  toJson({ capcli_version: SYSTEM_MANIFEST_VERSION, limits: DEFAULT_SYSTEM_LIMITS, blobs: DEFAULT_SYSTEM_BLOBS });

const tsconfigCore = (prefix: string, include: readonly string[], exclude: readonly string[]): string =>
  toJson({
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "bundler",
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      skipLibCheck: true,
      paths: Object.fromEntries(
        ["sdk", "protocol", "wire", "ext-sdk"].map((name) => [
          `@capcli/${name}`,
          [`${prefix}.capcli/worktree/${name}/index.d.ts`, `${prefix}.capcli/worktree/${name}/index.ts`],
        ]),
      ),
    },
    include,
    exclude,
  });

export const renderWorktreeTsconfig = (): string =>
  tsconfigCore(
    "./",
    [
      "cells/**/*.ts",
      "resources/**/*.ts",
      "scenarios/**/*.ts",
      "contracts/**/*.ts",
      "extensions/**/*.ts",
      ".capcli/worktree/contracts.d.ts",
    ],
    ["modules/**"],
  );

export const renderModuleTsconfig = (): string =>
  tsconfigCore(
    "../../",
    ["cells/**/*.ts", "resources/**/*.ts", "scenarios/**/*.ts", "contracts/**/*.ts", "lib/**/*.ts", "./contracts.d.ts"],
    ["extensions/**", "modules/**"],
  );

export const renderScaffoldFromCorr = (
  scrubbedPayload: JcsValue,
  targetKind: ScaffoldTargetKind,
  name: string,
  effectKinds: readonly string[],
): string => FROM_CORR_RENDERERS[targetKind](name, JSON.stringify(scrubbedPayload, null, 2), effectKinds);

export const renderScaffoldTarget = (kind: "cell" | "view" | "scenario", name: string): string => TARGET_RENDERERS[kind](name);

export const renderInstanceConfig = (env: RuntimeEnv, servers: readonly ServerConfig[] = []): string =>
  toJson({
    env,
    profile: env === "prod" ? "isolated" : "embedded",
    servers,
    mirror_sync: false,
    topology_mode: "standalone",
    journal_archive_mode: "disabled",
    sim: { mode: env === "prod" ? "prod-only" : "mock" },
    endpoints: {},
    vault: { backend: "aes256gcm" },
    max_workers: FROZEN_LIMITS.DEFAULT_WORKERS,
  });
