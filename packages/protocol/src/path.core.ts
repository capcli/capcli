import { parseJcs } from "./codec.core.js";
import {
  ARCHIVE_LIMITS,
  FROZEN_LIMITS,
  SHA256_HEX_RE,
  assertEntityId,
  hasCtrlChar,
  isModuleIdCore,
  isModuleSourcePath,
} from "./constants.core.js";
import { DiagCode, createCapcliError, failCore } from "./diagnostics.core.js";
import { cmpLex, fromEntries, isArrayOf, isJcsObject, objectEntries } from "./primitives.core.js";
import type { SourceArchive, SourceArchiveEntry } from "./protocol.types.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

const hasUnsafePathPrefix = (rawPath: string): boolean =>
  hasCtrlChar(rawPath) || rawPath.includes("\\") || rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath);

const hasUnsafePathSegment = (clean: string): boolean =>
  clean.length === 0 || clean.split("/").some((seg) => seg === "" || seg === "." || seg === ".." || seg !== seg.trim());

export function assertSafeRelativePath(rawPath: string): string {
  if (hasUnsafePathPrefix(rawPath) || rawPath.length > FROZEN_LIMITS.MAX_RELATIVE_PATH_CHARS) {
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `unsafe relative path ${JSON.stringify(rawPath)}`, culprit: "caller" });
  }
  const clean = rawPath.replace(/^(?:\.\/)+/, "");
  if (hasUnsafePathSegment(clean)) {
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `invalid relative path ${JSON.stringify(rawPath)}`,
      culprit: "caller",
    });
  }
  return clean;
}

const windowsSegment = (seg: string): string => {
  const trimmed = seg.replace(/ +$/, "");
  if (/^\.+$/.test(trimmed)) return trimmed.length <= 2 ? trimmed : "";
  return trimmed.replace(/[. ]+$/, "");
};

export function relativePathEscapes(rel: string, allowEqual: boolean): boolean {
  if (rel.startsWith("/") || rel.startsWith("\\") || /^[a-zA-Z]:/.test(rel)) return true;
  const windowsForm = rel.includes("\\");
  let depth = 0;
  for (const rawSeg of rel.split(/[\\/]/)) {
    const seg = windowsForm ? windowsSegment(rawSeg) : rawSeg;
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (depth === 0) return true;
      depth -= 1;
    } else depth += 1;
  }
  return depth === 0 && !allowEqual;
}

const DEVICE_PREFIX_RE = /^\\\\[?.]\\/;

function normalizeSegments(segments: readonly string[], floor: number, absolute: boolean): string[] {
  const out: string[] = [];
  for (const seg of segments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length > floor && out[out.length - 1] !== "..") out.pop();
      else if (!absolute) out.push(seg);
    } else out.push(seg);
  }
  return out;
}

export function confinedTarget(absRootDir: string, rawRelPath: string): string {
  const clean = assertSafeRelativePath(rawRelPath);
  if (absRootDir.length === 0 || /^[a-zA-Z]:(?![\\/])/.test(absRootDir))
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `confinement root must be an absolute path, got ${JSON.stringify(absRootDir)}`,
      culprit: "engine",
    });
  if (relativePathEscapes(clean, false))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `path escapes confinement ${rawRelPath}`, culprit: "engine" });
  if (DEVICE_PREFIX_RE.test(absRootDir)) {
    const root = absRootDir.replace(/\\+$/, "");
    return `${root}\\${clean.replaceAll("/", "\\")}`;
  }
  const posixRoot = absRootDir.replaceAll("\\", "/");
  const drive = /^[a-zA-Z]:/.exec(posixRoot)?.[0];
  const unc = drive === undefined && posixRoot.startsWith("//");
  let prefix = "";
  if (drive !== undefined) prefix = `${drive}/`;
  else if (unc) prefix = "//";
  else if (posixRoot.startsWith("/")) prefix = "/";
  const floor = unc ? 2 : 0;
  const rootSegments = normalizeSegments(posixRoot.slice(prefix.length).split("/"), floor, prefix.length > 0);
  return `${prefix}${[...rootSegments, ...clean.split("/")].join("/")}`;
}

const WINDOWS_DEVICE_STEM_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const WINDOWS_FORBIDDEN_CHARS_RE = /[<>:"|?*]/;

export const isPortableRelativePathCore = (path: string): boolean =>
  path
    .split("/")
    .every(
      (segment) =>
        segment.length > 0 &&
        !segment.endsWith(".") &&
        !WINDOWS_FORBIDDEN_CHARS_RE.test(segment) &&
        !WINDOWS_DEVICE_STEM_RE.test(segment.split(".")[0] ?? ""),
    );

export const pathFoldKeyCore = (path: string): string => path.toLowerCase();

export function resolveStateDir(envStateDir: string | undefined, workspaceDir: string): string {
  return envStateDir !== undefined && envStateDir.length > 0 ? envStateDir : `${workspaceDir}/.capcli`;
}

export function normPosix(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function dirOfPath(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i === -1 ? "" : path.slice(0, i);
}

export function joinPosix(base: string, rel: string): string {
  const out: string[] = [];
  for (const segment of `${base}/${rel}`.replace(/\\/g, "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") out.pop();
    else out.push(segment);
  }
  return out.join("/");
}

interface PosixRoot {
  readonly root: string;
  readonly segments: readonly string[];
}

const posixRootOf = (path: string): PosixRoot => {
  const normalized = path.replace(/\\/g, "/");
  const drive = /^[a-zA-Z]:/.exec(normalized)?.[0];
  if (drive !== undefined) return { root: `${drive.toLowerCase()}/`, segments: normalized.slice(drive.length).split("/") };
  if (normalized.startsWith("//")) {
    const parts = normalized.split("/").filter((segment) => segment.length > 0);
    return { root: `//${(parts[0] ?? "").toLowerCase()}/${(parts[1] ?? "").toLowerCase()}/`, segments: parts.slice(2) };
  }
  if (normalized.startsWith("/")) return { root: "/", segments: normalized.split("/") };
  return { root: "", segments: normalized.split("/") };
};

export function relativePosix(from: string, to: string): string {
  const fromRoot = posixRootOf(from);
  const toRoot = posixRootOf(to);
  if (fromRoot.root !== toRoot.root) return normPosix(to);
  const absolute = fromRoot.root.length > 0;
  const fromSegments = normalizeSegments(fromRoot.segments, 0, absolute);
  const toSegments = normalizeSegments(toRoot.segments, 0, absolute);
  let common = 0;
  while (common < fromSegments.length && common < toSegments.length && fromSegments[common] === toSegments[common]) common += 1;
  const rel = [...Array.from({ length: fromSegments.length - common }, () => ".."), ...toSegments.slice(common)].join("/");
  if (rel === "" || rel.startsWith(".")) return rel;
  return `./${rel}`;
}

export const BUNDLE_FILE_RE: RegExp =
  /^(?:registry\.json|contracts\.d\.ts|bundle\.sig\.json|vault_refs\.json|cells\/[A-Za-z0-9_-]+\.js|views\/[A-Za-z0-9_-]+\.sql)$/;

const assertArchiveEntryPath = (entry: SourceArchiveEntry, seen: ReadonlySet<string>): string => {
  const path = assertSafeRelativePath(entry.path);
  if (path.split("/").some((seg) => ARCHIVE_LIMITS.SKIP_DIRS.includes(seg))) {
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `forbidden archive path ${path}`, culprit: "caller" });
  }
  if (seen.has(path))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `duplicate archive path ${path}`, culprit: "caller" });
  return path;
};

export function normalizeArchiveEntries(entries: readonly SourceArchiveEntry[], sliceCell?: string): SourceArchive {
  const slice = sliceCell !== undefined && sliceCell.length > 0 ? assertEntityId(sliceCell, "slice cell") : undefined;
  if (entries.length > ARCHIVE_LIMITS.MAX_FILES) {
    throw createCapcliError({
      code: "E_EGRESS_OVERFLOW",
      remedy: `archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} files`,
      culprit: "caller",
      measured: entries.length,
      ceiling: ARCHIVE_LIMITS.MAX_FILES,
    });
  }
  const seen = new Set<string>();
  const out: SourceArchiveEntry[] = [];
  let totalBytes = 0;
  for (const entry of entries) {
    const path = assertArchiveEntryPath(entry, seen);
    if (path === ".capcli-root" || path === "instance.json") continue;
    seen.add(path);
    totalBytes += entry.bytes.byteLength;
    if (totalBytes > ARCHIVE_LIMITS.MAX_BYTES) {
      throw createCapcliError({
        code: "E_EGRESS_OVERFLOW",
        remedy: `archive exceeds ${ARCHIVE_LIMITS.MAX_BYTES} bytes`,
        culprit: "caller",
        measured: totalBytes,
        ceiling: ARCHIVE_LIMITS.MAX_BYTES,
      });
    }
    out.push({ path, bytes: entry.bytes.slice() });
  }
  out.sort((a, b) => cmpLex(a.path, b.path));
  return { entries: out, ...(slice !== undefined ? { slice } : {}) };
}

export function archivePathModule(path: string): string | undefined {
  const segments = path.split("/");
  if (!isPortableRelativePathCore(path)) failCore(DiagCode.E_CONTRACT_VIOLATION, `forbidden archive path ${path}`, "caller");
  if (segments.some((segment) => segment.toLowerCase() === "private"))
    failCore(DiagCode.E_CONTRACT_VIOLATION, `forbidden private archive path ${path}`, "caller");
  if (segments[0] !== "modules") {
    if (segments[0]?.toLowerCase() === "modules")
      failCore(DiagCode.E_CONTRACT_VIOLATION, `malformed module archive path ${path}`, "caller");
    return undefined;
  }
  const module_id = segments[1];
  if (module_id === undefined || segments.length < 3 || !isModuleIdCore(module_id))
    failCore(DiagCode.E_CONTRACT_VIOLATION, `malformed module archive path ${path}`, "caller");
  return module_id;
}

export function filterArchiveEntries(entries: readonly SourceArchiveEntry[], slice?: string): readonly SourceArchiveEntry[] {
  const folded = new Set<string>();
  for (const entry of entries) {
    const key = pathFoldKeyCore(entry.path);
    if (folded.has(key)) failCore(DiagCode.E_CONTRACT_VIOLATION, `duplicate archive path ${entry.path}`, "caller");
    folded.add(key);
  }
  const classified = entries.map((entry) => ({ entry, module_id: archivePathModule(entry.path) }));
  const slice_module = slice !== undefined && slice.length > 0 && classified.some((item) => item.module_id === slice) ? slice : undefined;
  return classified
    .filter((item) =>
      slice_module !== undefined
        ? item.entry.path === "system.manifest" || (item.module_id === slice_module && isModuleSourcePath(item.entry.path))
        : item.module_id === undefined || isModuleSourcePath(item.entry.path),
    )
    .map((item) => item.entry);
}

export function mapBlobRefs(value: JcsValue, resolve: (blobPath: string) => JcsValue): JcsValue {
  if (typeof value === "string" && value.startsWith("@blob:")) return resolve(value.slice(6));
  if (isArrayOf(value)) return value.map((item) => mapBlobRefs(item, resolve));
  if (isJcsObject(value)) return fromEntries(objectEntries(value).map(([k, v]) => [k, mapBlobRefs(v, resolve)]));
  return value;
}

export function assertResolvedPayload(value: JcsValue): JcsValue {
  if (typeof value === "string" && value.startsWith("@blob:"))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "unresolved @blob: reference in remote payload", culprit: "caller" });
  if (isArrayOf(value)) return value.map((item) => assertResolvedPayload(item));
  if (isJcsObject(value)) return fromEntries(objectEntries(value).map(([k, v]) => [k, assertResolvedPayload(v)]));
  return value;
}

export interface ManifestAnchor {
  readonly version: string;
  readonly files: Readonly<Record<string, string>>;
}

export interface ManifestAnchorParseOptions {
  readonly label: string;
  readonly file_pattern?: RegExp | undefined;
  readonly expected_version?: string | undefined;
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
  if (opts.expected_version !== undefined && version !== opts.expected_version)
    throw createCapcliError({
      code: "E_SCHEMA_DRIFT",
      remedy: `${opts.label} manifest version ${version} != expected ${opts.expected_version}`,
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
    if (!validEntryPath(name, opts.file_pattern) || typeof hash !== "string" || !SHA256_HEX_RE.test(hash)) {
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
  expected_version?: string,
): void {
  if (expected_version !== undefined && manifest.version !== expected_version)
    throw createCapcliError({
      code: "E_SCHEMA_DRIFT",
      remedy: `manifest version ${manifest.version} != expected ${expected_version}`,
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
