import { DiagCode, createCapcliError } from "@capcli/protocol";
import { currentExecPath, dirname, fileExists, fileUrlToPath, join, verifyAnchoredDirectory } from "@capcli/runtime";
import { SURFACE_ASSETS_MANIFEST_SHA256 } from "./assets-anchor.core.js";

const ASSETS_MANIFEST_VERSION = "1";

// Resolve relative to this module, not via package-name lookup from
// @capcli/runtime: runtime does not depend on surface, so name resolution
// from there fails in workspace-symlink layouts and silently skips integrity.
// Missing assets are a hard typed failure, never a silent skip: shipped
// layouts carry assets/ in the package or beside the compiled executable,
// and a source checkout carries them only after a build.
const assetsRootDir = (): string => {
  const moduleDir = dirname(fileUrlToPath(import.meta.url));
  const searched: string[] = [];
  if (!moduleDir.includes("$bunfs")) {
    const packageAssets = join(moduleDir, "..", "assets");
    searched.push(packageAssets);
    if (fileExists(packageAssets)) return packageAssets;
  }
  const exeAssets = join(dirname(currentExecPath()), "assets", "surface");
  searched.push(exeAssets);
  if (fileExists(exeAssets)) return exeAssets;
  throw createCapcliError({
    code: DiagCode.E_IO_UPSTREAM,
    remedy: `surface assets missing (searched ${searched.join(", ")}); run \`bun run build\` in the capcli checkout, or reinstall @capcli/surface / restore the assets directory beside the executable`,
    culprit: "engine",
  });
};

export function assertSurfaceAssetsIntegrity(): void {
  verifyAnchoredDirectory(assetsRootDir(), SURFACE_ASSETS_MANIFEST_SHA256, ASSETS_MANIFEST_VERSION);
}

export const embeddedAssetsDir = (name: string): string => {
  const dir = join(assetsRootDir(), name);
  if (!fileExists(dir))
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `surface assets missing ${name} under ${dirname(dir)}; run \`bun run build\` in the capcli checkout, or reinstall @capcli/surface / restore the assets directory beside the executable`,
      culprit: "engine",
    });
  return dir;
};
