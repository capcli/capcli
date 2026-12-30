import { DiagCode, cmpLex, createCapcliError, decodeUtf8Lossy, fromEntries, objectEntries } from "@capcli/protocol";
import {
  joinPath,
  pathExists,
  readDirNames,
  readFileBytes,
  readOptionalTextFile,
  resolveAnchoredAssetsDir,
  sha256Bytes,
  sha256Hex,
  verifyAnchoredDirectory,
} from "@capcli/runtime";
import { TS_LIB_MANIFEST_SHA256 } from "./ts-lib-anchor.core.js";

const anchoredTsLibDir = (expectedVersion?: string): string =>
  resolveAnchoredAssetsDir({
    moduleUrl: import.meta.url,
    packageAssetsRelPath: "../assets/ts-lib",
    exeAssetsRelPath: "assets/ts-lib",
    expectedManifestSha256: TS_LIB_MANIFEST_SHA256,
    expectedVersion,
    label: "bundled ts-lib",
    requiredFiles: ["lib.d.ts"],
  });

export const resolveTsLibDir = (): string => anchoredTsLibDir();

interface TsLibBundle {
  readonly files: Readonly<Record<string, string>>;
  readonly manifestText: string | null;
  readonly fileHashes: Readonly<Record<string, string>>;
}

export const readTsLibBundle = (tsLibDir: string): TsLibBundle => {
  if (!pathExists(tsLibDir))
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `bundled ts-lib assets missing at ${tsLibDir}; run \`bun run build\` from the repo root to generate them (a published install ships them under assets/ts-lib; reinstall @capcli/governance if they are absent)`,
      culprit: "engine",
    });
  const names = readDirNames(tsLibDir)
    .filter((f) => f.startsWith("lib") && f.endsWith(".d.ts"))
    .sort(cmpLex);
  const bytesByName = fromEntries(names.map((f) => [f, readFileBytes(joinPath(tsLibDir, f))]));
  return {
    files: fromEntries(objectEntries(bytesByName).map(([name, bytes]) => [name, decodeUtf8Lossy(bytes)])),
    manifestText: readOptionalTextFile(joinPath(tsLibDir, "manifest.json")),
    fileHashes: fromEntries(objectEntries(bytesByName).map(([name, bytes]) => [name, sha256Bytes(bytes)])),
  };
};

export const loadVerifiedTsLib = (explicitLib: string | null, tsVersion: string): TsLibBundle => {
  const tsLibDir = explicitLib ?? anchoredTsLibDir(tsVersion);
  const bundle = readTsLibBundle(tsLibDir);
  if (bundle.manifestText === null)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `ts-lib dir ${tsLibDir} has no manifest.json; run \`bun run build\` from the repo root to generate the bundled ts-lib assets, or point the ts-lib option at a complete anchored ts-lib directory`,
      culprit: "engine",
    });
  if (explicitLib !== null) verifyAnchoredDirectory(tsLibDir, sha256Hex(bundle.manifestText), tsVersion);
  return bundle;
};
