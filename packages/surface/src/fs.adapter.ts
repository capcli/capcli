import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeBase64Surface,
  decodeBase64TextSurface,
  encodeBase64BytesSurface,
  encodeBase64Surface,
  fileExistsSurface,
  readFileBytesSurface,
  readOptionalTextFile,
  readPayloadFileSafeSurface,
  readWorktreeBlobSafe,
  relativizeWorkspacePathSurface,
  resolveCanonicalPathSurface,
  sha256BytesSurface,
  walkWorktreeEntriesSurface,
  writeBinaryFileSurface,
  writeTextFile,
} from "@capcli/client";
import { fileExists, readFileBytes, writeConfinedFile, writeFileAtomic } from "@capcli/engine";
import { cmpLex, createCapcliError, extractErrCode } from "@capcli/protocol";

const PRIVATE_PATH_RE = /(?:^|\/)private(?:\/|$)|\.(?:key|db)$/;

export const decodeBase64 = (...args: Parameters<typeof decodeBase64Surface>): ReturnType<typeof decodeBase64Surface> =>
  decodeBase64Surface(...args);
export const decodeBase64Text = (...args: Parameters<typeof decodeBase64TextSurface>): ReturnType<typeof decodeBase64TextSurface> =>
  decodeBase64TextSurface(...args);
export const encodeBase64 = (...args: Parameters<typeof encodeBase64Surface>): ReturnType<typeof encodeBase64Surface> =>
  encodeBase64Surface(...args);
export const encodeBase64Bytes = (...args: Parameters<typeof encodeBase64BytesSurface>): ReturnType<typeof encodeBase64BytesSurface> =>
  encodeBase64BytesSurface(...args);

const modeFor = (filePath: string): number => (PRIVATE_PATH_RE.test(filePath) ? 0o600 : 0o644);

const errMessage = (err: Error | null, path: string): string => err?.message ?? `fs error on ${path}`;

export const wrapFsErr = (err: Error | null, path: string): Error => {
  if (err !== null && err.name === "CapcliDomainError") return err;
  const c = err !== null ? extractErrCode(err) : undefined;
  if (c === "ENOSPC") return createCapcliError("E_DISK_MARGIN", `no space: ${path}`, "engine");
  if (c === "ELOOP") return createCapcliError("E_CONTRACT_VIOLATION", `symlink forbidden: ${path}`, "caller");
  if (c === "ENOENT" || c === "ENOTDIR")
    return createCapcliError("E_CONTRACT_VIOLATION", `file not found: ${path}; check the path exists`, "caller");
  if (c === "EISDIR") return createCapcliError("E_CONTRACT_VIOLATION", `not a file: ${path}; pass a regular file path`, "caller");
  return createCapcliError("E_IO_UPSTREAM", `fs error on ${path}: ${errMessage(err, path)}`, "engine");
};

export const fileExistsAdapter = (...args: Parameters<typeof fileExistsSurface>): ReturnType<typeof fileExistsSurface> =>
  fileExistsSurface(...args);

export const readPayloadFileSafeAdapter = (
  ...args: Parameters<typeof readPayloadFileSafeSurface>
): ReturnType<typeof readPayloadFileSafeSurface> => readPayloadFileSafeSurface(...args);

export function writeBundleFilesAdapter(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  try {
    const entries = Object.entries(bundleFiles).sort(([a], [b]) => cmpLex(a, b));
    for (const [key, bytes] of entries) {
      writeConfinedFile(outDir, key, bytes, { mode: modeFor(`${outDir}/${key}`) });
    }
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, outDir);
  }
}

export const writeBinaryFileAdapter = (...args: Parameters<typeof writeBinaryFileSurface>): ReturnType<typeof writeBinaryFileSurface> =>
  writeBinaryFileSurface(...args);

export const readOptionalTextFileAdapter = (...args: Parameters<typeof readOptionalTextFile>): ReturnType<typeof readOptionalTextFile> =>
  readOptionalTextFile(...args);

export const writeTextFileAdapter = (...args: Parameters<typeof writeTextFile>): ReturnType<typeof writeTextFile> => writeTextFile(...args);

export const readFileBytesAdapter = (...args: Parameters<typeof readFileBytesSurface>): ReturnType<typeof readFileBytesSurface> =>
  readFileBytesSurface(...args);

const toFsPath = (raw: string): string => (raw.startsWith("file:") ? fileURLToPath(raw) : raw);
const pkgRootFromEntry = (entryPath: string, pkgName: string): string | null => {
  let dir = dirname(entryPath);
  for (;;) {
    const manifestPath = join(dir, "package.json");
    if (fileExists(manifestPath)) {
      const match = /"name"\s*:\s*"([^"]+)"/.exec(new TextDecoder().decode(readFileBytes(manifestPath)));
      if (match?.[1] === pkgName) return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
};

export const copyTreeSafe = (srcDir: string, dstDir: string): void => {
  for (const d of readdirSync(srcDir, { withFileTypes: true })) {
    if (d.isSymbolicLink()) throw createCapcliError("E_CONTRACT_VIOLATION", `symlink in embedded sdk: ${d.name}`, "engine");
    const src = join(srcDir, d.name);
    const dst = join(dstDir, d.name);
    if (d.isDirectory()) {
      copyTreeSafe(src, dst);
      continue;
    }
    if (!d.isFile() || d.name === "contracts.d.ts") continue;
    writeFileAtomic(dst, readFileBytes(src), { mode: 0o644 });
  }
};

export const packageSrcDir = (pkgRoot: string, label: string): string => {
  const src = ["dist", "src"].map((sub) => join(pkgRoot, sub)).find((dir) => fileExists(dir));
  if (src === undefined) throw createCapcliError("E_IO_UPSTREAM", `missing package contents for ${label}`, "engine");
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

export const relativizeWorkspacePathAdapter = (
  ...args: Parameters<typeof relativizeWorkspacePathSurface>
): ReturnType<typeof relativizeWorkspacePathSurface> => relativizeWorkspacePathSurface(...args);

export const readWorktreeBlobSafeAdapter = (...args: Parameters<typeof readWorktreeBlobSafe>): ReturnType<typeof readWorktreeBlobSafe> =>
  readWorktreeBlobSafe(...args);

export const resolveCanonicalPathAdapter = (
  ...args: Parameters<typeof resolveCanonicalPathSurface>
): ReturnType<typeof resolveCanonicalPathSurface> => resolveCanonicalPathSurface(...args);

export const walkWorktreeEntriesAdapter = (
  ...args: Parameters<typeof walkWorktreeEntriesSurface>
): ReturnType<typeof walkWorktreeEntriesSurface> => walkWorktreeEntriesSurface(...args);

export const sha256BytesAdapter = (...args: Parameters<typeof sha256BytesSurface>): ReturnType<typeof sha256BytesSurface> =>
  sha256BytesSurface(...args);
