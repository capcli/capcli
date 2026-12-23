import { dirname, join } from "node:path";
import { fileExists, verifyAnchoredDirectory } from "@capcli/runtime";
import { SURFACE_ASSETS_MANIFEST_SHA256 } from "./assets-anchor.core.js";

const ASSETS_MANIFEST_VERSION = "1";

const assetsRootDir = (): string | null => {
  const moduleDir = join(import.meta.dir, "..", "assets");
  if (fileExists(moduleDir)) return moduleDir;
  const exeDir = join(dirname(process.execPath), "assets");
  return import.meta.dir.includes("$bunfs") && fileExists(exeDir) ? exeDir : null;
};

export function assertSurfaceAssetsIntegrityAdapter(): void {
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
