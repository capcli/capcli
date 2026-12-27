import {
  ARCHIVE_LIMITS,
  DiagCode,
  ENTITY_ID_RE,
  type InitTemplateManifest,
  SKILL_MD_FILE,
  type ServerConfig,
  createCapcliError,
  isJcsObject,
  parseJcs,
  parseSystemManifest,
} from "@capcli/protocol";

export interface TemplateFileDigest {
  readonly sha256: string;
  readonly bytes: number;
}

export interface PlannedTemplateFile {
  readonly source: string;
  readonly dest: "workspace" | "state";
  readonly destRel: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface InitTemplatePlanCore {
  readonly manifest: InitTemplateManifest;
  readonly files: readonly PlannedTemplateFile[];
  readonly servers: readonly ServerConfig[];
  readonly viewProviders: readonly string[];
  readonly totalBytes: number;
}

const fail: (remedy: string) => never = (remedy) => {
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy, culprit: "caller" });
};

const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

export function assertLocalTemplateDirCore(template: string): string {
  if (template.length === 0) return fail("--template requires a local directory path");
  if (template.startsWith("//") || /^[^/\\]+@[^/\\]+:/.test(template) || (URL_SCHEME_RE.test(template) && !WINDOWS_DRIVE_RE.test(template)))
    return fail(`--template accepts a local directory only, never a URL: ${JSON.stringify(template)}`);
  return template;
}

const INIT_OWNED_WORKSPACE_FILES: readonly string[] = [".capcli-root", "tsconfig.json", SKILL_MD_FILE, "instance.json"];

export function classifyTemplateFileCore(rel: string): "workspace" | "state" {
  if (rel === "capcli-template.json") return fail("template manifest files must not list capcli-template.json");
  if (rel.startsWith("private/extensions/")) {
    const rest = rel.slice("private/extensions/".length);
    const slash = rest.indexOf("/");
    const id = slash === -1 ? rest : rest.slice(0, slash);
    if (slash === -1 || slash === rest.length - 1 || !ENTITY_ID_RE.test(id))
      return fail(`template extension payload must live under private/extensions/<id>/: ${JSON.stringify(rel)}`);
    return "state";
  }
  if (rel === "private" || rel.startsWith("private/") || rel === ".capcli" || rel.startsWith(".capcli/"))
    return fail(`template file ${JSON.stringify(rel)} targets init-owned state; extension payloads live under private/extensions/<id>/`);
  if (INIT_OWNED_WORKSPACE_FILES.includes(rel))
    return fail(`template file ${JSON.stringify(rel)} is written by capcli init and must not be declared in files`);
  return "workspace";
}

function planServersCore(manifest: InitTemplateManifest, digests: ReadonlyMap<string, TemplateFileDigest>): readonly ServerConfig[] {
  return (manifest.servers ?? []).map((spec) => {
    const digest = digests.get(spec.bin);
    if (digest === undefined)
      return fail(
        `template server ${JSON.stringify(spec.id)} bin ${JSON.stringify(spec.bin)} is not declared in files; declare the private/extensions/${spec.id}/ payload in files`,
      );
    if (spec.bin_sha256 !== undefined && spec.bin_sha256 !== digest.sha256)
      return fail(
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
    return fail(`template declares ${manifest.files.length} files, ceiling is ${ARCHIVE_LIMITS.MAX_FILES}`);
  const files = manifest.files.map((source): PlannedTemplateFile => {
    const digest = digests.get(source);
    if (digest === undefined) return fail(`template file ${JSON.stringify(source)} is missing from the template directory`);
    const declared = manifest.files_sha256?.[source];
    if (declared !== undefined && declared !== digest.sha256)
      return fail(`template file ${JSON.stringify(source)} files_sha256 mismatch: manifest ${declared}, copied bytes ${digest.sha256}`);
    return { source, dest: classifyTemplateFileCore(source), destRel: source, sha256: digest.sha256, bytes: digest.bytes };
  });
  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  if (totalBytes > ARCHIVE_LIMITS.MAX_BYTES) return fail(`template payload is ${totalBytes} bytes, ceiling is ${ARCHIVE_LIMITS.MAX_BYTES}`);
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
          if (!isJcsObject(raw)) return fail("template system.manifest must be a JSON object");
          return { ...raw };
        })();
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(doc)) if (key !== "view_providers") out[key] = value;
  if (merged.length > 0) out["view_providers"] = merged;
  return `${JSON.stringify(out, null, 2)}\n`;
}
