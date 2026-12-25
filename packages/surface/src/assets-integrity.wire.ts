import { currentExecPath, dirname, fileExists, fileUrlToPath, join, verifyAnchoredDirectory } from "@capcli/runtime";
import { SURFACE_ASSETS_MANIFEST_SHA256 } from "./assets-anchor.core.js";

const ASSETS_MANIFEST_VERSION = "1";

// Resolve relative to this module, not via package-name lookup from
// @capcli/runtime: runtime does not depend on surface, so name resolution
// from there fails in workspace-symlink layouts and silently skips integrity.
const assetsRootDir = (): string | null => {
  const moduleDir = dirname(fileUrlToPath(import.meta.url));
  if (!moduleDir.includes("$bunfs")) {
    const packageAssets = join(moduleDir, "..", "assets");
    if (fileExists(packageAssets)) return packageAssets;
  }
  const exeDir = join(dirname(currentExecPath()), "assets", "surface");
  return fileExists(exeDir) ? exeDir : null;
};

export function assertSurfaceAssetsIntegrity(): void {
  const root = assetsRootDir();
  if (root === null) return;
  verifyAnchoredDirectory(root, SURFACE_ASSETS_MANIFEST_SHA256, ASSETS_MANIFEST_VERSION);
}

export const embeddedAssetsDir = (name: string): string | null => {
  const root = assetsRootDir();
  if (root === null) return null;
  const dir = join(root, name);
  return fileExists(dir) ? dir : null;
};
