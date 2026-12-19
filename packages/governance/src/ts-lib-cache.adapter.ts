import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { cmpLex } from "@capcli/protocol";

const req = createRequire(import.meta.url);

let cachedLibDir: string | null = null;
let cachedLibFiles: Readonly<Record<string, string>> | null = null;

export const resolveTsLibDirAdapter = (): string => {
  if (cachedLibDir === null) cachedLibDir = dirname(req.resolve("typescript/lib/lib.d.ts"));
  return cachedLibDir;
};

export const readTsLibFilesAdapter = (tsLibDir: string): Readonly<Record<string, string>> => {
  if (cachedLibFiles !== null) return cachedLibFiles;
  cachedLibFiles = Object.fromEntries(
    readdirSync(tsLibDir)
      .filter((f) => f.startsWith("lib") && f.endsWith(".d.ts"))
      .sort(cmpLex)
      .map((f) => [f, readFileSync(`${tsLibDir}/${f}`, "utf8")]),
  );
  return cachedLibFiles;
};
