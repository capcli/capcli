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

export function relativePathEscapes(rel: string, allowEqual: boolean): boolean {
  if (rel === "") return !allowEqual;
  return rel.startsWith("..") || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel);
}

export function confinedTarget(absRootDir: string, rawRelPath: string): string {
  const clean = assertSafeRelativePath(rawRelPath);
  const root = absRootDir.length > 1 ? absRootDir.replace(/\/+$/, "") : absRootDir;
  const target = root === "/" ? `/${clean}` : `${root}/${clean}`;
  const rel = target.slice(root === "/" ? 1 : root.length + 1);
  if (relativePathEscapes(rel, false))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `path escapes confinement ${rawRelPath}`, culprit: "engine" });
  return target;
}
