import { DiagCode, cmpLex, createCapcliError, decodeUtf8Lossy, fromEntries, objectEntries } from "@capcli/protocol";
import {
  currentExecPath,
  dirname,
  fileUrlToPath,
  join,
  pathExists,
  readDirNames,
  readFileBytes,
  readOptionalTextFile,
  resolve,
  sha256Bytes,
  sha256Hex,
  verifyAnchoredDirectory,
} from "@capcli/runtime";
import { TS_LIB_MANIFEST_SHA256 } from "./ts-lib-anchor.core.js";

export const bundledTsLibDir = (): string => resolve(dirname(fileUrlToPath(import.meta.url)), "..", "assets", "ts-lib");

const tryBundledTsLib = (): string | null => {
  const dir = bundledTsLibDir();
  if (pathExists(join(dir, "manifest.json")) && pathExists(join(dir, "lib.d.ts"))) return dir;
  const exeDir = join(dirname(currentExecPath()), "assets", "ts-lib");
  return dirname(fileUrlToPath(import.meta.url)).includes("$bunfs") && pathExists(join(exeDir, "manifest.json")) ? exeDir : null;
};

/**
 * The bundled assets are build-generated (gitignored in a source checkout,
 * shipped in the published package) and pinned by the embedded manifest
 * anchor, so an installed typescript/lib is never a substitute: it carries
 * no manifest.json and cannot pass anchor verification. Missing assets are
 * a typed failure naming the remedy, never a raw ENOENT or a silent
 * fallback to an unanchored lib.
 */
const missingAssetsError = (dir: string): Error =>
  createCapcliError({
    code: DiagCode.E_IO_UPSTREAM,
    remedy: `bundled ts-lib assets missing at ${dir}; run \`bun run build\` from the repo root to generate them (a published install ships them under assets/ts-lib; reinstall @capcli/governance if they are absent)`,
    culprit: "engine",
  });

export const resolveTsLibDir = (): string => {
  const found = tryBundledTsLib();
  if (found === null) throw missingAssetsError(bundledTsLibDir());
  return found;
};

interface TsLibBundle {
  readonly files: Readonly<Record<string, string>>;
  readonly manifestText: string | null;
  readonly fileHashes: Readonly<Record<string, string>>;
}

/**
 * File hashes are over the raw bytes on disk, matching the build-time
 * manifest and anchored-directory verification byte for byte; line endings
 * are never normalized, so a CRLF-converted asset fails verification and
 * the remedy is regeneration (`bun run build`), not re-hashing.
 */
export const readTsLibBundle = (tsLibDir: string): TsLibBundle => {
  if (!pathExists(tsLibDir)) throw missingAssetsError(tsLibDir);
  const names = readDirNames(tsLibDir)
    .filter((f) => f.startsWith("lib") && f.endsWith(".d.ts"))
    .sort(cmpLex);
  const bytesByName = fromEntries(names.map((f) => [f, readFileBytes(join(tsLibDir, f))]));
  return {
    files: fromEntries(objectEntries(bytesByName).map(([name, bytes]) => [name, decodeUtf8Lossy(bytes)])),
    manifestText: readOptionalTextFile(join(tsLibDir, "manifest.json")),
    fileHashes: fromEntries(objectEntries(bytesByName).map(([name, bytes]) => [name, sha256Bytes(bytes)])),
  };
};

/**
 * Load + anchor-verify the ts-lib bundle: bundled lib pinned by the embedded
 * manifest hash, explicit lib dir by its own manifest hash. Single
 * anchored-directory verification for both.
 */
export const loadVerifiedTsLib = (explicitLib: string | null, tsVersion: string): TsLibBundle => {
  const tsLibDir = explicitLib ?? resolveTsLibDir();
  const bundle = readTsLibBundle(tsLibDir);
  if (bundle.manifestText === null)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `ts-lib dir ${tsLibDir} has no manifest.json; run \`bun run build\` from the repo root to generate the bundled ts-lib assets, or point the ts-lib option at a complete anchored ts-lib directory`,
      culprit: "engine",
    });
  verifyAnchoredDirectory(tsLibDir, explicitLib === null ? TS_LIB_MANIFEST_SHA256 : sha256Hex(bundle.manifestText), tsVersion);
  return bundle;
};
