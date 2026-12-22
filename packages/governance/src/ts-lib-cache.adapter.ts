import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cmpLex, createCapcliError } from "@capcli/protocol";

const req = createRequire(import.meta.url);

let cachedLibDir: string | null = null;

export const bundledTsLibDirAdapter = (): string => fileURLToPath(new URL("../assets/ts-lib", import.meta.url));

const tryBundledTsLib = (): string | null => {
  const dir = bundledTsLibDirAdapter();
  if (existsSync(join(dir, "manifest.json")) && existsSync(join(dir, "lib.d.ts"))) return dir;
  const exeDir = join(dirname(process.execPath), "assets", "ts-lib");
  return import.meta.dir.includes("$bunfs") && existsSync(join(exeDir, "manifest.json")) ? exeDir : null;
};

const tryResolveTsLib = (): string | null => {
  try {
    return dirname(req.resolve("typescript/lib/lib.d.ts"));
  } catch {
    return null;
  }
};

export const resolveTsLibDirAdapter = (): string => {
  if (cachedLibDir === null) {
    const found = tryBundledTsLib() ?? tryResolveTsLib();
    if (found === null) throw createCapcliError("E_IO_UPSTREAM", "typescript lib directory not found", "engine");
    cachedLibDir = found;
  }
  return cachedLibDir;
};

export const readTsLibFilesAdapter = (tsLibDir: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    readdirSync(tsLibDir)
      .filter((f) => f.startsWith("lib") && f.endsWith(".d.ts"))
      .sort(cmpLex)
      .map((f) => [f, readFileSync(`${tsLibDir}/${f}`, "utf8")]),
  );

export interface TsLibBundleAdapter {
  readonly files: Readonly<Record<string, string>>;
  readonly manifestText: string | null;
  readonly manifestSha256: string | null;
  readonly fileHashes: Readonly<Record<string, string>>;
}

export const readTsLibBundleAdapter = (tsLibDir: string): TsLibBundleAdapter => {
  const files = readTsLibFilesAdapter(tsLibDir);
  const manifestPath = join(tsLibDir, "manifest.json");
  const manifestText = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null;
  return {
    files,
    manifestText,
    manifestSha256: manifestText === null ? null : new Bun.CryptoHasher("sha256").update(manifestText, "utf8").digest("hex"),
    fileHashes: Object.fromEntries(
      Object.entries(files).map(([name, text]) => [name, new Bun.CryptoHasher("sha256").update(text, "utf8").digest("hex")]),
    ),
  };
};
