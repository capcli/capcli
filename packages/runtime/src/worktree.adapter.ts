import type { Stats } from "node:fs";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  ARCHIVE_LIMITS,
  DiagCode,
  type SourceArchiveEntry,
  assertSafeRelativePath,
  createCapcliError,
  decodeUtf8,
  isEnoent,
  relativePathEscapes,
} from "@capcli/protocol";
import { fsExists, readConfinedBytes } from "./fs-safe.adapter.js";

export function readConfinedText(rootDir: string, rawRelPath: string, maxBytes: number): string {
  return decodeUtf8(readConfinedBytes(rootDir, rawRelPath, maxBytes));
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
    if (fsExists(resolve(cur, ".capcli-root"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return base;
    cur = parent;
  }
}

export function pkgRootFromEntry(entryPath: string, pkgName: string): string | null {
  let dir = dirname(entryPath);
  for (;;) {
    const manifestPath = join(dir, "package.json");
    if (existsSync(manifestPath)) {
      const match = /"name"\s*:\s*"([^"]+)"/.exec(readFileSync(manifestPath, "utf8"));
      if (match?.[1] === pkgName) return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function walkWorktreeEntries(
  rootDir: string,
  opts?: { readonly skipDirs?: ReadonlySet<string>; readonly maxFiles?: number; readonly maxBytes?: number },
): readonly SourceArchiveEntry[] {
  const skip = opts?.skipDirs ?? ARCHIVE_LIMITS.SKIP_DIRS;
  const maxFiles = opts?.maxFiles ?? ARCHIVE_LIMITS.MAX_FILES;
  const maxBytes = opts?.maxBytes ?? ARCHIVE_LIMITS.MAX_BYTES;
  const root = resolve(rootDir);
  const out: SourceArchiveEntry[] = [];
  let totalBytes = 0;
  const lstatSafe = (p: string): Stats | null => {
    try {
      return lstatSync(p);
    } catch (err) {
      if (isEnoent(err instanceof Error ? err : null)) return null;
      throw err;
    }
  };
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (out.length >= maxFiles) return;
      const abs = `${dir}/${name}`;
      const relPath = rel.length === 0 ? name : `${rel}/${name}`;
      const st = lstatSafe(abs);
      if (st === null || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (!skip.has(name)) walk(abs, relPath);
        continue;
      }
      if (!st.isFile()) continue;
      const bytes = readConfinedBytes(root, relPath, maxBytes);
      totalBytes += bytes.byteLength;
      if (totalBytes > maxBytes)
        throw createCapcliError({ code: DiagCode.E_EGRESS_OVERFLOW, remedy: `archive walk exceeded ${maxBytes} bytes`, culprit: "engine" });
      out.push({ path: assertSafeRelativePath(relPath), bytes });
    }
  };
  walk(root, "");
  return out;
}
