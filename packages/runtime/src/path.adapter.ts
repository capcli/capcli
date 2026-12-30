import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { relativePathEscapes } from "@capcli/protocol";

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

export function relativePosix(from: string, to: string): string {
  const rel = relative(from, to).replace(/\\/g, "/");
  if (rel === "" || rel.startsWith(".") || rel.startsWith("/") || /^[a-zA-Z]:\//.test(rel)) return rel;
  return `./${rel}`;
}

export function isPathInsideDir(candidatePath: string, rootDir: string): boolean {
  try {
    return !relativePathEscapes(relative(realpathSync(rootDir), realpathSync(candidatePath)), false);
  } catch {
    return false;
  }
}

const relOrTarget = (base: string, target: string, displayTarget: string): string => {
  const rel = relative(base, target);
  return rel.length > 0 && !relativePathEscapes(rel, false) ? normPosix(rel) : displayTarget;
};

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

export function relativizeWorkspacePath(workspaceDir: string, target: string, opts?: { readonly realpathBase?: boolean }): string {
  if (!isAbsolute(target)) return target;
  if (opts?.realpathBase === true) return relOrTarget(canonicalPath(workspaceDir), canonicalPath(target), target);
  return relOrTarget(resolve(workspaceDir), resolve(target), target);
}

export function resolveWorkspaceDir(startDir: string = process.cwd()): string {
  const base = resolve(startDir);
  for (let cur = base; ; ) {
    if (existsSync(resolve(cur, ".capcli-root"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return base;
    cur = parent;
  }
}
