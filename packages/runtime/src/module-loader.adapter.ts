import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const decodeFileUrlPath = (url: string, platform: string): string => {
  const parsed = new URL(url);
  const pathname = decodeURIComponent(parsed.pathname);
  if (platform !== "win32") return pathname;
  if (parsed.hostname.length > 0 && parsed.hostname !== "localhost") return `\\\\${parsed.hostname}${pathname.replaceAll("/", "\\")}`;
  const drive = /^\/([A-Za-z]:)(\/.*)?$/.exec(pathname);
  if (drive !== null) return `${drive[1]}${(drive[2] ?? "\\").replaceAll("/", "\\")}`;
  return pathname.replaceAll("/", "\\");
};

export function fileUrlToPathWithPlatform(url: string, platform: string): string {
  if (!url.startsWith("file:")) return url;
  if (platform === process.platform) {
    try {
      return fileURLToPath(url);
    } catch {
      return decodeFileUrlPath(url, platform);
    }
  }
  return decodeFileUrlPath(url, platform);
}

export function fileUrlToPath(url: string): string {
  return fileUrlToPathWithPlatform(url, process.platform);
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

export function isBunfsPath(path: string): boolean {
  return path.includes("$bunfs") || /^[bB]:[\\/]~BUN[\\/]/.test(path);
}

export function resolvePkgRoot(resolvedEntry: string | null, pkgName: string): string | null {
  if (resolvedEntry !== null && !isBunfsPath(resolvedEntry)) return pkgRootFromEntry(resolvedEntry, pkgName);
  return null;
}
