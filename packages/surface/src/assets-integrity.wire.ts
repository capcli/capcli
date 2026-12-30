import { DiagCode, createCapcliError } from "@capcli/protocol";
import { fileExists, joinPath, resolveAnchoredAssetsDir } from "@capcli/runtime";
import { SURFACE_ASSETS_MANIFEST_SHA256 } from "./assets-anchor.core.js";

const ASSETS_MANIFEST_VERSION = "1";

const assetsRootDir = (): string =>
  resolveAnchoredAssetsDir({
    moduleUrl: import.meta.url,
    packageAssetsRelPath: "../assets",
    exeAssetsRelPath: "assets/surface",
    expectedManifestSha256: SURFACE_ASSETS_MANIFEST_SHA256,
    expectedVersion: ASSETS_MANIFEST_VERSION,
    label: "surface",
  });

export function assertSurfaceAssetsIntegrity(): void {
  assetsRootDir();
}

export const embeddedAssetsDir = (name: string): string => {
  const dir = joinPath(assetsRootDir(), name);
  if (!fileExists(dir))
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `surface assets missing ${name}; run \`bun run build\` in the capcli checkout, or reinstall @capcli/surface / restore the assets directory beside the executable`,
      culprit: "engine",
    });
  return dir;
};
