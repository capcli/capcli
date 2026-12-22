import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeBase64,
  decodeBase64Text,
  encodeBase64,
  encodeBase64Bytes,
  fileExists,
  readConfinedBytes,
  readFileBytes,
  readOptionalFileText,
  walkSafeDir,
  writeConfinedFile,
  writeFileAtomic,
} from "@capcli/engine";
import { ARCHIVE_LIMITS, FROZEN_LIMITS, assertSafeRelativePath, cmpLex, createCapcliError, extractErrCode } from "@capcli/protocol";

const utf8 = new TextDecoder("utf-8", { fatal: true });
const enc = new TextEncoder();
const PRIVATE_PATH_RE = /(?:^|\/)private(?:\/|$)|\.(?:key|db)$/;

export { decodeBase64, decodeBase64Text, encodeBase64, encodeBase64Bytes };

const modeFor = (filePath: string): number => (PRIVATE_PATH_RE.test(filePath) ? 0o600 : 0o644);
const dirModeFor = (filePath: string): number => (PRIVATE_PATH_RE.test(filePath) ? 0o700 : 0o755);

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

const isMissing = (err: Error | null): boolean => {
  const c = err !== null ? extractErrCode(err) : undefined;
  return c === "ENOENT" || c === "ENOTDIR";
};

export function fileExistsAdapter(filePath: string): boolean {
  return fileExists(filePath);
}

export function readPayloadFileSafeAdapter(rawPath: string, worktreeDir: string): string {
  try {
    return utf8.decode(readConfinedBytes(worktreeDir, assertSafeRelativePath(rawPath), FROZEN_LIMITS.MAX_RPC_BYTES));
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, rawPath);
  }
}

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

export function writeBinaryFileAdapter(outPath: string, bytes: Uint8Array): void {
  writeFileAtomic(outPath, bytes, { mode: modeFor(outPath), dirMode: dirModeFor(outPath) });
}

export function readOptionalTextFileAdapter(filePath: string): string | null {
  return readOptionalFileText(filePath);
}

export function writeTextFileAdapter(filePath: string, content: string): void {
  writeBinaryFileAdapter(filePath, enc.encode(content));
}

export function readFileBytesAdapter(filePath: string): Uint8Array {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) throw createCapcliError("E_CONTRACT_VIOLATION", `symlink forbidden: ${filePath}`, "caller");
    if (!stat.isFile())
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        `not a regular file: ${filePath}; pass a regular file path (directory, FIFO, device, and socket sources are rejected)`,
        "caller",
      );
    return readFileBytes(filePath, FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES);
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, filePath);
  }
}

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
  const dir = join(import.meta.dir, "..", "assets", name);
  return fileExists(dir) ? dir : null;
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

export function relativizeWorkspacePathAdapter(workspaceDir: string, target: string): string {
  if (!isAbsolute(target)) return target;
  const rel = relative(resolve(workspaceDir), resolve(target));
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel) ? rel : target;
}

export function readWorktreeBlobSafeAdapter(rawPath: string, worktreeDir: string): Uint8Array {
  try {
    const clean = assertSafeRelativePath(rawPath);
    if (clean === ".capcli" || clean.startsWith(".capcli/"))
      throw createCapcliError("E_CONTRACT_VIOLATION", `blob source ${JSON.stringify(rawPath)} is under .capcli and is rejected`, "caller");
    const realBase = realpathSync(worktreeDir);
    const realTarget = realpathSync(join(realBase, clean));
    const rel = relative(realBase, realTarget);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel))
      throw createCapcliError("E_CONTRACT_VIOLATION", `blob source ${JSON.stringify(rawPath)} escapes the workspace`, "caller");
    return readConfinedBytes(worktreeDir, clean, FROZEN_LIMITS.MAX_RPC_BYTES);
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, rawPath);
  }
}

export function resolveCanonicalPathAdapter(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch (err) {
    if (isMissing(err instanceof Error ? err : null)) return resolve(filePath);
    throw wrapFsErr(err instanceof Error ? err : null, filePath);
  }
}

export function walkWorktreeEntriesAdapter(worktreeDir: string): ReturnType<typeof walkSafeDir> {
  return walkSafeDir(worktreeDir, {
    skipDirs: ARCHIVE_LIMITS.SKIP_DIRS,
    maxFiles: ARCHIVE_LIMITS.MAX_FILES,
    maxBytes: ARCHIVE_LIMITS.MAX_BYTES,
  });
}

export const sha256BytesAdapter = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
