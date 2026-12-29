import type { InitCommandOptions, VerbResult } from "@capcli/protocol";
import {
  ARCHIVE_LIMITS,
  INIT_PROFILES,
  contractFail,
  decodeUtf8,
  parseJcs,
  parseTemplateManifestCore,
  pickOneOf,
  suggestionSuffix,
} from "@capcli/protocol";
import { fileExists, isAbsolutePath, join, lstat, readConfinedBytes, resolve, sha256Bytes, writeConfinedFile } from "@capcli/runtime";
import { assertSurfaceAssetsIntegrity, embeddedAssetsDir } from "./assets-integrity.wire.js";
import {
  type InitTemplatePlanCore,
  type PlannedTemplateFile,
  type TemplateFileDigest,
  assertLocalTemplateDirCore,
  mergeSystemManifestCore,
  planInitTemplateCore,
} from "./init-template.core.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import type { SurfaceContext } from "./surface.types.js";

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
    current = join(current, part);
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
    return { dir: join(embeddedAssetsDir("profiles"), profile), label: `profile ${profile}` };
  }
  if (options.template !== undefined) {
    const template = assertLocalTemplateDirCore(options.template);
    const dir = isAbsolutePath(template) ? resolve(template) : resolve(join(ctx.workspaceDir, template));
    return { dir, label: template };
  }
  return contractFail("init template resolution requires --profile or --template");
}

export function resolveInitTemplatePlan(ctx: SurfaceContext, options: InitCommandOptions): InitTemplatePlan {
  if (fileExists(join(ctx.workspaceDir, ".capcli-root")) || fileExists(join(ctx.workspaceDir, "system.manifest")))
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
    for (let i = 1; i <= parts.length; i++) track(join(root, ...parts.slice(0, i)));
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
