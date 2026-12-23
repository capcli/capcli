import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DiagCode, cmpLex, createCapcliError, objectEntries } from "@capcli/protocol";
import { readDirEntriesSync } from "@capcli/runtime";
import {
  fileExists,
  pkgRootFromEntry,
  privateAwareFileMode,
  readFileBytes,
  wrapFsErr,
  writeAtomicBytes,
  writeConfinedFile,
} from "@capcli/runtime";

export function writeBundleFilesAdapter(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  try {
    const entries = objectEntries(bundleFiles).sort(([a], [b]) => cmpLex(a, b));
    for (const [key, bytes] of entries) {
      writeConfinedFile(outDir, key, bytes, { mode: privateAwareFileMode(`${outDir}/${key}`) });
    }
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, outDir);
  }
}

const toFsPath = (raw: string): string => (raw.startsWith("file:") ? fileURLToPath(raw) : raw);

export const copyTreeSafe = (srcDir: string, dstDir: string): void => {
  for (const d of readDirEntriesSync(srcDir, { withFileTypes: true })) {
    if (d.isSymbolicLink())
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `symlink in embedded sdk: ${d.name}`, culprit: "engine" });
    const src = join(srcDir, d.name);
    const dst = join(dstDir, d.name);
    if (d.isDirectory()) {
      copyTreeSafe(src, dst);
      continue;
    }
    if (!d.isFile() || d.name === "contracts.d.ts") continue;
    writeAtomicBytes(dst, readFileBytes(src), { mode: 0o644 });
  }
};

export const packageSrcDir = (pkgRoot: string, label: string): string => {
  const src = ["dist", "src"].map((sub) => join(pkgRoot, sub)).find((dir) => fileExists(dir));
  if (src === undefined)
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `missing package contents for ${label}`, culprit: "engine" });
  return src;
};

export const resolveEntryPath = (pkgName: string): string | null => {
  try {
    return toFsPath(import.meta.resolve(pkgName));
  } catch {
    return null;
  }
};

export const resolvePkgRoot = (resolvedEntry: string | null, pkgName: string): string | null => {
  if (resolvedEntry !== null && !resolvedEntry.includes("$bunfs")) return pkgRootFromEntry(resolvedEntry, pkgName);
  return null;
};

export const flattenedPkgJson = (name: string, hasJs: boolean): string =>
  `${JSON.stringify(
    {
      name: `@capcli/${name}`,
      version: "1.0.0",
      type: "module",
      exports: {
        ".": {
          types: hasJs ? "./index.d.ts" : "./index.ts",
          default: hasJs ? "./index.js" : "./index.ts",
        },
      },
    },
    null,
    2,
  )}\n`;
