import { FROZEN_LIMITS, hasCtrlChar } from "./constants.core.js";
import { createCapcliError } from "./diagnostics.core.js";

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

const SAFE_SEGMENT_RE: RegExp = /^[A-Za-z0-9._-]+$/;

export function assertSafeId(value: string, label: string): string {
  if (!SAFE_SEGMENT_RE.test(value) || value === "." || value === "..") {
    throw createCapcliError({ code: "E_IO_UPSTREAM", remedy: `Unsafe ${label} path component "${value}"`, culprit: "caller" });
  }
  return value;
}
