import { DiagCode, assertManifestHashesCore, createCapcliError, decodeUtf8Lossy, parseManifestAnchorCore } from "@capcli/protocol";
import { sha256Bytes } from "./crypto.adapter.js";
import { fileExists, readFileBytes, resolveCanonicalPath, walkDir } from "./fs.adapter.js";
import { fileUrlToPath, isBunfsPath } from "./module-loader.adapter.js";
import { joinPath, parentDir, resolvePath } from "./path.adapter.js";
import { bunExecutableOrThrow } from "./process.adapter.js";

const MANIFEST_FILE_NAME = "manifest.json";

export function verifyAnchoredDirectory(
  dir: string,
  expected_manifest_sha256: string,
  expected_version?: string,
): Readonly<Record<string, string>> {
  const manifestPath = joinPath(dir, MANIFEST_FILE_NAME);
  if (!fileExists(manifestPath))
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `manifest.json missing in ${dir}`, culprit: "engine" });
  const manifestBytes = readFileBytes(manifestPath);
  const manifest = parseManifestAnchorCore(decodeUtf8Lossy(manifestBytes), {
    label: "anchored directory manifest",
    expected_version,
  });
  if (isBunfsPath(dir)) return manifest.files;
  const actualManifestSha = sha256Bytes(manifestBytes);
  if (actualManifestSha !== expected_manifest_sha256)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `manifest sha256 ${actualManifestSha} mismatch with embedded anchor`,
      culprit: "engine",
    });
  const realDir = resolveCanonicalPath(dir);
  const actual: string[] = [];
  walkDir(realDir, (entry) => {
    if (entry.kind === "symlink")
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `symlink forbidden: ${entry.relPath}`, culprit: "engine" });
    if (entry.kind === "other")
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `not a regular file: ${entry.relPath}`, culprit: "engine" });
    if (entry.kind === "file") actual.push(entry.relPath);
    return undefined;
  });
  actual.sort();
  const hashes: Record<string, string> = {};
  for (const rel of actual) {
    if (rel === MANIFEST_FILE_NAME) continue;
    hashes[rel] = sha256Bytes(readFileBytes(joinPath(realDir, rel)));
  }
  assertManifestHashesCore(manifest, hashes, expected_version);
  return manifest.files;
}

interface AnchoredAssetsDirInput {
  readonly module_url: string;
  readonly package_assets_rel_path: string;
  readonly exe_assets_rel_path: string;
  readonly expected_manifest_sha256: string;
  readonly expected_version?: string | undefined;
  readonly label: string;
  readonly required_files?: readonly string[] | undefined;
  readonly exec_path?: string | undefined;
}

export function resolveAnchoredAssetsDir(input: AnchoredAssetsDirInput): string {
  const moduleDir = parentDir(fileUrlToPath(input.module_url));
  const searched: string[] = [];
  const candidates: string[] = [];
  candidates.push(resolvePath(moduleDir, input.package_assets_rel_path));
  candidates.push(joinPath(parentDir(input.exec_path ?? bunExecutableOrThrow()), input.exe_assets_rel_path));
  for (const dir of candidates) {
    searched.push(dir);
    if (!fileExists(joinPath(dir, MANIFEST_FILE_NAME))) continue;
    if (input.required_files !== undefined && !input.required_files.every((name) => fileExists(joinPath(dir, name)))) continue;
    verifyAnchoredDirectory(dir, input.expected_manifest_sha256, input.expected_version);
    return dir;
  }
  throw createCapcliError({
    code: DiagCode.E_IO_UPSTREAM,
    remedy: `${input.label} assets missing (searched ${searched.join(", ")}); run \`bun run build\` in the capcli checkout, or reinstall the package / restore the assets directory beside the executable`,
    culprit: "engine",
  });
}
