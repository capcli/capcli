import { createCapcliError } from "./diagnostics.core.js";
import { SHA256_HEX_RE } from "./ids.core.js";
import { parseJcs } from "./jcs.core.js";
import { cmpLex, isJcsObject, objectEntries } from "./object.core.js";
import type { JcsObject } from "./wire.types.js";

export interface ManifestAnchor {
  readonly version: string;
  readonly files: Readonly<Record<string, string>>;
}

export interface ManifestAnchorParseOptions {
  readonly label: string;
  readonly filePattern?: RegExp | undefined;
  readonly expectedVersion?: string | undefined;
}

const validEntryPath = (rel: string, pattern: RegExp | undefined): boolean => {
  if (rel.length === 0 || rel.includes("..")) return false;
  return pattern === undefined ? !rel.startsWith("/") : pattern.test(rel);
};

const parseManifestObject = (text: string, label: string): JcsObject => {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(text);
  } catch {
    throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${label} manifest.json is corrupt`, culprit: "engine" });
  }
  if (!isJcsObject(parsed))
    throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${label} manifest must be an object`, culprit: "engine" });
  return parsed;
};

const manifestVersionOf = (parsed: JcsObject, opts: ManifestAnchorParseOptions): string => {
  const rawVersion = parsed["version"];
  if ((typeof rawVersion !== "string" && typeof rawVersion !== "number") || rawVersion === null)
    throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${opts.label} manifest missing version`, culprit: "engine" });
  const version = String(rawVersion);
  if (version.length === 0)
    throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${opts.label} manifest version is empty`, culprit: "engine" });
  if (opts.expectedVersion !== undefined && version !== opts.expectedVersion)
    throw createCapcliError({
      code: "E_SCHEMA_DRIFT",
      remedy: `${opts.label} manifest version ${version} != expected ${opts.expectedVersion}`,
      culprit: "engine",
    });
  return version;
};

const manifestFilesOf = (parsed: JcsObject, opts: ManifestAnchorParseOptions): Readonly<Record<string, string>> => {
  const filesRaw = parsed["files"];
  if (!isJcsObject(filesRaw))
    throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${opts.label} manifest missing files`, culprit: "engine" });
  const entries = objectEntries(filesRaw);
  if (entries.length === 0)
    throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${opts.label} manifest has no files`, culprit: "engine" });
  const files: Record<string, string> = {};
  for (const [name, hash] of entries) {
    if (!validEntryPath(name, opts.filePattern) || typeof hash !== "string" || !SHA256_HEX_RE.test(hash)) {
      throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${opts.label} manifest corrupt entry ${name}`, culprit: "engine" });
    }
    files[name] = hash;
  }
  return Object.freeze(files);
};

export function parseManifestAnchorCore(text: string, opts: ManifestAnchorParseOptions): ManifestAnchor {
  const parsed = parseManifestObject(text, opts.label);
  return { version: manifestVersionOf(parsed, opts), files: manifestFilesOf(parsed, opts) };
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
