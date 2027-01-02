import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { relativePosix } from "@capcli/protocol";

const IS_WIN32 = process.platform === "win32";

export function parentDir(path: string): string {
  return dirname(path);
}

export function isAbsolutePath(path: string): boolean {
  return isAbsolute(path);
}

export function joinPath(...parts: readonly string[]): string {
  return join(...parts);
}

export function relativePath(from: string, to: string): string {
  return relative(from, to);
}

export function resolvePath(...parts: readonly string[]): string {
  return resolve(...parts);
}

const insideRelPath = (base: string, target: string): string | null => {
  const rel = IS_WIN32 ? relativePosix(base.toLowerCase(), target.toLowerCase()) : relativePosix(base, target);
  if (!rel.startsWith("./")) return null;
  if (!IS_WIN32) return rel.slice(2);
  const segmentCount = rel.slice(2).split("/").length;
  const targetSegments = target
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  return targetSegments.slice(-segmentCount).join("/");
};

export function isPathInsideDir(candidatePath: string, rootDir: string): boolean {
  try {
    return insideRelPath(realpathSync(rootDir), realpathSync(candidatePath)) !== null;
  } catch {
    return false;
  }
}

const relOrTarget = (base: string, target: string, displayTarget: string): string => insideRelPath(base, target) ?? displayTarget;

const canonicalPath = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return resolve(path);
    }
  }
};

export function relativizePath(rootDir: string, target: string, opts?: { readonly realpathBase?: boolean }): string {
  if (!isAbsolute(target)) return target;
  if (opts?.realpathBase === true) return relOrTarget(canonicalPath(rootDir), canonicalPath(target), target);
  return relOrTarget(resolve(rootDir), resolve(target), target);
}

export function resolveAncestorDir(startDir: string, markerFile: string): string {
  const base = resolve(startDir);
  for (let cur = base; ; ) {
    if (existsSync(resolve(cur, markerFile))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return base;
    cur = parent;
  }
}
