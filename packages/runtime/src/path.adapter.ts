import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { relativePathEscapes } from "@capcli/protocol";

export { dirname, isAbsolute, join, relative, resolve };

/** POSIX-normalize separators and strip a leading ./ (governance posix-path semantics). */
export function normPosix(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function dirOfPath(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

export function joinPosix(base: string, rel: string): string {
  const out: string[] = [];
  for (const segment of `${base}/${rel}`.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") out.pop();
    else out.push(segment);
  }
  return out.join("/");
}

export function relativePosix(from: string, to: string): string {
  const rel = relative(from, to).replace(/\\/g, "/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

export function isPathInsideDir(candidatePath: string, rootDir: string): boolean {
  try {
    return !relativePathEscapes(relative(realpathSync(rootDir), realpathSync(candidatePath)), false);
  } catch {
    return false;
  }
}

export function relativizeWorkspacePath(workspaceDir: string, target: string, opts?: { readonly realpathBase?: boolean }): string {
  if (!isAbsolute(target)) return target;
  let base = workspaceDir;
  if (opts?.realpathBase === true) {
    try {
      base = realpathSync(workspaceDir);
    } catch {
      return target;
    }
    const rel = relative(base, target);
    return rel.length > 0 && !relativePathEscapes(rel, false) ? rel : target;
  }
  const rel = relative(resolve(workspaceDir), resolve(target));
  return rel.length > 0 && !relativePathEscapes(rel, false) ? rel : target;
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
