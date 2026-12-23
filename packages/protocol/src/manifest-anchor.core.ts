import { createCapcliError } from "./diagnostics.core.js";
import { parseJcs } from "./jcs.core.js";
import { cmpLex, isJcsObject, objectEntries } from "./primitives.core.js";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface ManifestAnchor {
  readonly version: string;
  readonly files: Readonly<Record<string, string>>;
}

export interface ManifestAnchorParseOptions {
  readonly label: string;
  readonly filePattern?: RegExp | undefined;
  readonly expectedVersion?: string | undefined;
}

const drift = (label: string, msg: string): never => {
  throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${label} ${msg}`, culprit: "engine" });
};

const validEntryPath = (rel: string, pattern: RegExp | undefined): boolean => {
  if (rel.length === 0 || rel.includes("..")) return false;
  return pattern === undefined ? !rel.startsWith("/") : pattern.test(rel);
};

export function parseManifestAnchorCore(text: string, opts: ManifestAnchorParseOptions): ManifestAnchor {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(text);
  } catch {
    return drift(opts.label, "manifest.json is corrupt");
  }
  if (!isJcsObject(parsed)) return drift(opts.label, "manifest must be an object");
  const rawVersion = parsed["version"];
  if ((typeof rawVersion !== "string" && typeof rawVersion !== "number") || rawVersion === null)
    return drift(opts.label, "manifest missing version");
  const version = String(rawVersion);
  if (version.length === 0) return drift(opts.label, "manifest version is empty");
  if (opts.expectedVersion !== undefined && version !== opts.expectedVersion)
    return drift(opts.label, `manifest version ${version} != expected ${opts.expectedVersion}`);
  const filesRaw = parsed["files"];
  if (!isJcsObject(filesRaw)) return drift(opts.label, "manifest missing files");
  const entries = objectEntries(filesRaw);
  if (entries.length === 0) return drift(opts.label, "manifest has no files");
  const files: Record<string, string> = {};
  for (const [name, hash] of entries) {
    if (!validEntryPath(name, opts.filePattern) || typeof hash !== "string" || !SHA256_HEX_RE.test(hash)) {
      return drift(opts.label, `manifest corrupt entry ${name}`);
    }
    files[name] = hash;
  }
  return { version, files: Object.freeze(files) };
}

export function assertManifestHashesCore(
  manifest: ManifestAnchor,
  actualHashes: Readonly<Record<string, string>>,
  expectedVersion?: string,
): void {
  if (expectedVersion !== undefined && manifest.version !== expectedVersion)
    throw createCapcliError({
      code: "E_SCHEMA_DRIFT",
      remedy: `manifest version ${manifest.version} != expected ${expectedVersion}`,
      culprit: "engine",
    });
  const manifestNames = Object.keys(manifest.files).sort(cmpLex);
  const actualNames = Object.keys(actualHashes).sort(cmpLex);
  if (manifestNames.join("\n") !== actualNames.join("\n"))
    throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: "files differ from manifest file list", culprit: "engine" });
  for (const name of manifestNames) {
    if (actualHashes[name] !== manifest.files[name])
      throw createCapcliError({
        code: "E_SCHEMA_DRIFT",
        remedy: `file ${name} sha256 mismatch with manifest`,
        culprit: "engine",
      });
  }
}
