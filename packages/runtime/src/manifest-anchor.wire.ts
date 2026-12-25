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
import { join } from "./path.adapter.js";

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
