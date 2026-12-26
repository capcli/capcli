import { createCapcliError } from "./diagnostics.core.js";
import { hasCtrlChar } from "./ids.core.js";
import { FROZEN_LIMITS } from "./limits.core.js";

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

/** Win32 segment after trailing dot/space stripping; `.` and `..` survive, longer dot runs vanish. */
const windowsSegment = (seg: string): string => {
  const trimmed = seg.replace(/ +$/, "");
  if (/^\.+$/.test(trimmed)) return trimmed.length <= 2 ? trimmed : "";
  return trimmed.replace(/[. ]+$/, "");
};

/**
 * True when a relative path denotes the confinement root itself or anything outside it.
 * Both `/` and `\` separate segments on every host, so `..foo.txt` stays inside while
 * `../escape`, `..\escape`, and `a/../../escape` escape. Absolute forms (POSIX `/`,
 * Windows root-relative `\`, UNC `\\`, any drive prefix `C:`) always escape.
 */
export function relativePathEscapes(rel: string, allowEqual: boolean): boolean {
  if (rel.startsWith("/") || rel.startsWith("\\") || /^[a-zA-Z]:/.test(rel)) return true;
  const windowsForm = rel.includes("\\");
  let depth = 0;
  for (const rawSeg of rel.split(/[\\/]/)) {
    // Win32 strips trailing dots/spaces per segment; a backslash path is judged after that rewrite.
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

/**
 * Lexically resolves `.`/`..` segments. Absolute roots clamp at the first `floor`
 * segments (root, drive, or UNC share); relative roots keep leading `..` segments.
 */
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

/**
 * Joins a safe relative path under a confinement root and returns the posix-normalized
 * form: forward slashes throughout, drive and UNC prefixes preserved (`C:/state/x`,
 * `//server/share/x`). Protocol stays pure, so native-separator conversion belongs to
 * the IO edge; Windows file APIs accept the forward-slash form. Extended-length and
 * device roots (`\\?\`, `\\.\`) keep native backslashes, which those prefixes require.
 */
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

/**
 * Portable relative paths (bundle entries, vault refs) are POSIX-form on the
 * wire and materialize on every supported filesystem: no segment is a
 * Windows device name, ends in a dot, or carries a character Windows forbids
 * in file names (`:` also opens an NTFS alternate data stream).
 */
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

/** Case-folded uniqueness key: folded duplicates collide on case-insensitive filesystems. */
export const pathFoldKeyCore = (path: string): string => path.toLowerCase();
