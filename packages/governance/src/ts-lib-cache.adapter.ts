import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { cmpLex, createCapcliError } from "@capcli/protocol";

const req = createRequire(import.meta.url);

let cachedLibDir: string | null = null;
const cachedLibFilesByDir = new Map<string, Readonly<Record<string, string>>>();

const tryResolveTsLib = (): string | null => {
  try {
    return dirname(req.resolve("typescript/lib/lib.d.ts"));
  } catch {
    return null;
  }
};

const fallbackTsLib = (): string | null => {
  const candidates = [
    join(dirname(process.execPath), "..", "node_modules", "typescript", "lib"),
    join(process.cwd(), "node_modules", "typescript", "lib"),
  ];
  return candidates.find((dir) => existsSync(join(dir, "lib.d.ts"))) ?? null;
};

export const resolveTsLibDirAdapter = (): string => {
  if (cachedLibDir === null) {
    const found = tryResolveTsLib() ?? fallbackTsLib();
    if (found === null) throw createCapcliError("E_IO_UPSTREAM", "typescript lib directory not found", "engine");
    cachedLibDir = found;
  }
  return cachedLibDir;
};

export const readTsLibFilesAdapter = (tsLibDir: string): Readonly<Record<string, string>> => {
  const hit = cachedLibFilesByDir.get(tsLibDir);
  if (hit !== undefined) return hit;
  const files = Object.fromEntries(
    readdirSync(tsLibDir)
      .filter((f) => f.startsWith("lib") && f.endsWith(".d.ts"))
      .sort(cmpLex)
      .map((f) => [f, readFileSync(`${tsLibDir}/${f}`, "utf8")]),
  );
  cachedLibFilesByDir.set(tsLibDir, files);
  return files;
};
