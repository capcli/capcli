import {
  DiagCode,
  type ManifestAnchor,
  assertManifestHashesCore,
  createCapcliError,
  decodeUtf8Lossy,
  parseManifestAnchorCore,
} from "@capcli/protocol";
import { sha256Bytes } from "./crypto.adapter.js";
import { fileExists, readFileBytes, resolveCanonicalPath, walkDir } from "./fs.adapter.js";
import { fileUrlToPath, isBunfsPath } from "./module-loader.adapter.js";
import { dirname, join, resolve } from "./path.adapter.js";
import { currentExecPath } from "./process.adapter.js";

export const MANIFEST_FILE_NAME = "manifest.json";

function drift(msg: string): never {
  throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: msg, culprit: "engine" });
}

export function parseAnchoredManifest(text: string, expectedVersion?: string): ManifestAnchor {
  return parseManifestAnchorCore(text, { label: "anchored directory", expectedVersion });
}

export function verifyAnchoredDirectory(
  dir: string,
  expectedManifestSha256: string,
  expectedVersion?: string,
): Readonly<Record<string, string>> {
  const manifestPath = join(dir, MANIFEST_FILE_NAME);
  if (!fileExists(manifestPath)) drift(`manifest.json missing in ${dir}`);
  const manifestBytes = readFileBytes(manifestPath);
  const actualManifestSha = sha256Bytes(manifestBytes);
  if (actualManifestSha !== expectedManifestSha256) drift(`manifest sha256 ${actualManifestSha} mismatch with embedded anchor`);
  const manifest = parseManifestAnchorCore(decodeUtf8Lossy(manifestBytes), {
    label: "anchored directory manifest",
    expectedVersion,
  });
  const realDir = resolveCanonicalPath(dir);
  const actual: string[] = [];
  walkDir(realDir, (entry) => {
    if (entry.kind === "symlink") drift(`symlink forbidden: ${entry.relPath}`);
    if (entry.kind === "other") drift(`not a regular file: ${entry.relPath}`);
    if (entry.kind === "file") actual.push(entry.relPath);
    return undefined;
  });
  actual.sort();
  const hashes: Record<string, string> = {};
  for (const rel of actual) {
    if (rel === MANIFEST_FILE_NAME) continue;
    hashes[rel] = sha256Bytes(readFileBytes(join(realDir, rel)));
  }
  assertManifestHashesCore(manifest, hashes, expectedVersion);
  return manifest.files;
}

export interface AnchoredAssetsDirInput {
  readonly moduleUrl: string;
  readonly packageAssetsRelPath: string;
  readonly exeAssetsRelPath: string;
  readonly expectedManifestSha256: string;
  readonly expectedVersion?: string | undefined;
  readonly label: string;
  readonly requiredFiles?: readonly string[] | undefined;
  readonly execPath?: string | undefined;
}

export function resolveAnchoredAssetsDir(input: AnchoredAssetsDirInput): string {
  const moduleDir = dirname(fileUrlToPath(input.moduleUrl));
  const searched: string[] = [];
  const candidates: string[] = [];
  if (!isBunfsPath(moduleDir)) candidates.push(resolve(moduleDir, input.packageAssetsRelPath));
  candidates.push(join(dirname(input.execPath ?? currentExecPath()), input.exeAssetsRelPath));
  for (const dir of candidates) {
    searched.push(dir);
    if (!fileExists(join(dir, MANIFEST_FILE_NAME))) continue;
    if (input.requiredFiles !== undefined && !input.requiredFiles.every((name) => fileExists(join(dir, name)))) continue;
    verifyAnchoredDirectory(dir, input.expectedManifestSha256, input.expectedVersion);
    return dir;
  }
  throw createCapcliError({
    code: DiagCode.E_IO_UPSTREAM,
    remedy: `${input.label} assets missing (searched ${searched.join(", ")}); run \`bun run build\` in the capcli checkout, or reinstall the package / restore the assets directory beside the executable`,
    culprit: "engine",
  });
}
