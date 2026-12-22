import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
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

const enc = new TextEncoder();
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

const wrapFsErr = (err: Error | null, path: string): Error => {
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
const pkgRootFromEntry = (entryPath: string): string => {
  const dir = dirname(entryPath);
  const b = basename(dir);
  return b === "src" || b === "dist" ? dirname(dir) : dir;
};

const copyTreeSafe = (srcDir: string, dstDir: string): void => {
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

const packageSrcDir = (pkgRoot: string, label: string): string => {
  const src = ["dist", "src"].map((sub) => join(pkgRoot, sub)).find((dir) => fileExists(dir));
  if (src === undefined) throw createCapcliError("E_IO_UPSTREAM", `missing package contents for ${label}`, "engine");
  return src;
};

const resolveEntryPath = (pkgName: string): string | null => {
  try {
    return toFsPath(import.meta.resolve(pkgName));
  } catch {
    return null;
  }
};

const embeddedAssetsDir = (name: string): string | null => {
  const moduleDir = join(import.meta.dir, "..", "assets", name);
  if (fileExists(moduleDir)) return moduleDir;
  const exeDir = join(dirname(process.execPath), "assets", name);
  return import.meta.dir.includes("$bunfs") && fileExists(exeDir) ? exeDir : null;
};

const resolvePkgRoot = (resolvedEntry: string | null): string | null => {
  if (resolvedEntry !== null && !resolvedEntry.includes("$bunfs")) return pkgRootFromEntry(resolvedEntry);
  return null;
};

const flattenedPkgJson = (name: string, hasJs: boolean): string =>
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

const materializeOneEmbedded = (worktreeDir: string, name: "sdk" | "protocol"): void => {
  const assets = embeddedAssetsDir(name);
  const root = assets === null ? resolvePkgRoot(resolveEntryPath(`@capcli/${name}`)) : null;
  const srcDir = assets ?? (root === null ? null : packageSrcDir(root, `@capcli/${name}`));
  if (srcDir === null)
    throw createCapcliError("E_IO_UPSTREAM", `missing embedded assets and installed package for @capcli/${name}`, "engine");
  copyTreeSafe(srcDir, join(worktreeDir, name));
  writeFileAtomic(join(worktreeDir, name, "package.json"), enc.encode(flattenedPkgJson(name, fileExists(join(srcDir, "index.js")))), {
    mode: 0o644,
  });
};

const materializeContracts = (worktreeDir: string): void => {
  const assets = embeddedAssetsDir("contracts");
  const root = assets === null ? resolvePkgRoot(resolveEntryPath("@capcli/contracts")) : null;
  const dir = assets ?? (root === null ? null : packageSrcDir(root, "@capcli/contracts"));
  if (dir === null)
    throw createCapcliError("E_IO_UPSTREAM", "missing embedded assets and installed package for @capcli/contracts", "engine");
  const index = fileExists(join(dir, "index.d.ts")) ? join(dir, "index.d.ts") : join(dir, "index.ts");
  writeFileAtomic(join(worktreeDir, "contracts.d.ts"), readFileBytes(index), { mode: 0o644 });
  for (const sibling of ["contracts.types.d.ts", "contracts.types.ts"]) {
    const siblingPath = join(dir, sibling);
    if (fileExists(siblingPath)) writeFileAtomic(join(worktreeDir, sibling), readFileBytes(siblingPath), { mode: 0o644 });
  }
};

export function materializeEmbeddedSdkAdapter(worktreeDir: string): void {
  try {
    materializeOneEmbedded(worktreeDir, "sdk");
    materializeOneEmbedded(worktreeDir, "protocol");
    materializeContracts(worktreeDir);
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, worktreeDir);
  }
}

export function materializeWorktreeSdk(worktreeDir: string, contractsDts: string): void {
  materializeEmbeddedSdkAdapter(worktreeDir);
  if (contractsDts.length > 0) writeTextFileAdapter(join(worktreeDir, "contracts.d.ts"), contractsDts);
}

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
