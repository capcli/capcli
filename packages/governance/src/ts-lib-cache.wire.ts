import { DiagCode, cmpLex, createCapcliError, fromEntries, objectEntries } from "@capcli/protocol";
import {
  currentExecPath,
  dirname,
  fileUrlToPath,
  join,
  pathExists,
  readDirNames,
  readOptionalTextFile,
  readTextFile,
  resolve,
  resolveEntryPath,
  sha256Hex,
} from "@capcli/runtime";

export const bundledTsLibDir = (): string => resolve(dirname(fileUrlToPath(import.meta.url)), "..", "assets", "ts-lib");

const tryBundledTsLib = (): string | null => {
  const dir = bundledTsLibDir();
  if (pathExists(join(dir, "manifest.json")) && pathExists(join(dir, "lib.d.ts"))) return dir;
  const exeDir = join(dirname(currentExecPath()), "assets", "ts-lib");
  return dirname(fileUrlToPath(import.meta.url)).includes("$bunfs") && pathExists(join(exeDir, "manifest.json")) ? exeDir : null;
};

const tryResolveTsLib = (): string | null => {
  const entry = resolveEntryPath("typescript");
  return entry === null ? null : dirname(entry);
};

export const resolveTsLibDir = (): string => {
  const found = tryBundledTsLib() ?? tryResolveTsLib();
  if (found === null)
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: "typescript lib directory not found", culprit: "engine" });
  return found;
};

const readTsLibFiles = (tsLibDir: string): Readonly<Record<string, string>> =>
  fromEntries(
    readDirNames(tsLibDir)
      .filter((f) => f.startsWith("lib") && f.endsWith(".d.ts"))
      .sort(cmpLex)
      .map((f) => [f, readTextFile(join(tsLibDir, f))]),
  );

interface TsLibBundle {
  readonly files: Readonly<Record<string, string>>;
  readonly manifestText: string | null;
  readonly fileHashes: Readonly<Record<string, string>>;
}

export const readTsLibBundle = (tsLibDir: string): TsLibBundle => {
  const files = readTsLibFiles(tsLibDir);
  return {
    files,
    manifestText: readOptionalTextFile(join(tsLibDir, "manifest.json")),
    fileHashes: fromEntries(objectEntries(files).map(([name, text]) => [name, sha256Hex(text)])),
  };
};
