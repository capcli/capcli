import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { cmpLex } from "@capcli/protocol";

const req = createRequire(import.meta.url);

let cachedLibDir: string | null = null;
const cachedLibFilesByDir = new Map<string, Readonly<Record<string, string>>>();

export const resolveTsLibDirAdapter = (): string => {
  if (cachedLibDir === null) cachedLibDir = dirname(req.resolve("typescript/lib/lib.d.ts"));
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
