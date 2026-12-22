import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256BytesSurface } from "@capcli/client";
import { fileExists, readFileBytes } from "@capcli/engine";
import { cmpLex, createCapcliError, isJcsObject, parseJcs } from "@capcli/protocol";
import { SURFACE_ASSETS_MANIFEST_SHA256 } from "./assets-anchor.types.js";

const assetsRootDir = (): string | null => {
  const moduleDir = join(import.meta.dir, "..", "assets");
  if (fileExists(moduleDir)) return moduleDir;
  const exeDir = join(dirname(process.execPath), "assets");
  return import.meta.dir.includes("$bunfs") && fileExists(exeDir) ? exeDir : null;
};

const drift = (msg: string): never => {
  throw createCapcliError("E_SCHEMA_DRIFT", msg, "engine");
};

const collectAssetFiles = (dir: string, prefix: string, out: string[]): void => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = `${prefix}/${entry.name}`;
    if (entry.isSymbolicLink()) drift(`surface asset symlink forbidden: ${rel}`);
    if (entry.isDirectory()) collectAssetFiles(join(dir, entry.name), rel, out);
    else if (entry.isFile()) out.push(rel);
    else drift(`surface asset not a regular file: ${rel}`);
  }
};

const parseManifestFiles = (manifestBytes: Uint8Array): Record<string, string> => {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(new TextDecoder().decode(manifestBytes));
  } catch {
    drift("corrupt surface assets manifest.json");
    return {};
  }
  if (!isJcsObject(parsed) || parsed["version"] !== 1 || !isJcsObject(parsed["files"])) {
    drift("surface assets manifest must be {version:1, files:{...}}");
    return {};
  }
  const expected: Record<string, string> = {};
  for (const [rel, hash] of Object.entries(parsed["files"])) {
    const validPath = /^(sdk|protocol|contracts)\/[A-Za-z0-9._/-]+$/.test(rel) && !rel.includes("..");
    if (!validPath || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
      drift(`surface assets manifest corrupt entry ${rel}`);
      continue;
    }
    expected[rel] = hash;
  }
  return expected;
};

const assertAssetFilesMatch = (root: string, expected: Readonly<Record<string, string>>): void => {
  const actual: string[] = [];
  for (const pkg of ["sdk", "protocol", "contracts"]) {
    if (!fileExists(join(root, pkg))) drift(`surface assets missing ${pkg}/`);
    collectAssetFiles(join(root, pkg), pkg, actual);
  }
  actual.sort(cmpLex);
  if (actual.join("\n") !== Object.keys(expected).sort(cmpLex).join("\n")) drift("surface asset files differ from manifest file list");
  for (const rel of actual) {
    if (sha256BytesSurface(readFileBytes(join(root, rel))) !== expected[rel]) drift(`surface asset ${rel} sha256 mismatch with manifest`);
  }
};

export function assertSurfaceAssetsIntegrityAdapter(): void {
  const root = assetsRootDir();
  if (root === null) return;
  const manifestPath = join(root, "manifest.json");
  if (!fileExists(manifestPath)) drift("surface assets manifest.json missing");
  const manifestBytes = readFileBytes(manifestPath);
  if (sha256BytesSurface(manifestBytes) !== SURFACE_ASSETS_MANIFEST_SHA256)
    drift("surface assets manifest sha256 mismatch with embedded anchor");
  assertAssetFilesMatch(root, parseManifestFiles(manifestBytes));
}

export const embeddedAssetsDir = (name: string): string | null => {
  const root = assetsRootDir();
  if (root === null) return null;
  const dir = join(root, name);
  return fileExists(dir) ? dir : null;
};
