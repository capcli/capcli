import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Sole owner of node:module/node:url style resolution. import.meta.resolve is
// used instead of createRequire so no require shim leaks to consumers.
export function fileUrlToPath(url: string): string {
  return url.startsWith("file:") ? fileURLToPath(url) : url;
}

export function resolveEntryPath(pkgName: string): string | null {
  try {
    return fileUrlToPath(import.meta.resolve(pkgName));
  } catch {
    return null;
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

export function resolvePkgRoot(resolvedEntry: string | null, pkgName: string): string | null {
  if (resolvedEntry !== null && !resolvedEntry.includes("$bunfs")) return pkgRootFromEntry(resolvedEntry, pkgName);
  return null;
}
