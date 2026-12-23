import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  DiagCode,
  type ManifestAnchor,
  assertManifestHashesCore,
  createCapcliError,
  decodeUtf8Lossy,
  parseManifestAnchorCore,
} from "@capcli/protocol";
import { sha256Bytes } from "./crypto.adapter.js";
import { fileExists, readFileBytes, realpathSyncPath } from "./fs-safe.adapter.js";

export const MANIFEST_FILE_NAME = "manifest.json";

const collectFiles = (dir: string, prefix: string, out: string[]): void => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isSymbolicLink()) drift(`symlink forbidden: ${rel}`);
    if (entry.isDirectory()) collectFiles(join(dir, entry.name), rel, out);
    else if (entry.isFile()) out.push(rel);
    else drift(`not a regular file: ${rel}`);
  }
};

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
  const realDir = realpathSyncPath(dir);
  const actual: string[] = [];
  collectFiles(realDir, "", actual);
  actual.sort();
  const hashes: Record<string, string> = {};
  for (const rel of actual) {
    if (rel === MANIFEST_FILE_NAME) continue;
    hashes[rel] = sha256Bytes(readFileBytes(join(realDir, rel)));
  }
  assertManifestHashesCore(manifest, hashes, expectedVersion);
  return manifest.files;
}
