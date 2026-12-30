import {
  ARCHIVE_LIMITS,
  ENTITY_ID_RE,
  INIT_PROFILES,
  type InitCommandOptions,
  type InitTemplateManifest,
  SKILL_MD_FILE,
  type ServerConfig,
  type VerbResult,
  contractFail,
  decodeUtf8,
  isJcsObject,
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
import { assertSurfaceAssetsIntegrity, embeddedAssetsDir } from "./assets-integrity.wire.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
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
  return {
    manifest,
    files,
    servers: planServersCore(manifest, digests),
    viewProviders: [...(manifest.view_providers ?? [])],
    totalBytes,
  };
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
  return {
    ok: true,
    verb: "init",
    stateModified: false,
    data: toJcsObjectCore({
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
    nextCommand: options.profile !== undefined ? `capcli init --profile ${options.profile}` : "capcli init --template <dir>",
  };
}
