import {
  constants,
  type Dirent,
  type Stats,
  mkdirSync,
  chmodSync as nodeChmodSync,
  closeSync as nodeCloseSync,
  copyFileSync as nodeCopyFileSync,
  cpSync as nodeCpSync,
  existsSync as nodeExistsSync,
  fstatSync as nodeFstatSync,
  fsyncSync as nodeFsyncSync,
  lstatSync as nodeLstatSync,
  mkdtempSync as nodeMkdtempSync,
  openSync as nodeOpenSync,
  readFileSync as nodeReadFileSync,
  readSync as nodeReadSync,
  statSync as nodeStatSync,
  unlinkSync as nodeUnlinkSync,
  writeSync as nodeWriteSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  ARCHIVE_LIMITS,
  DiagCode,
  type DiagnosticCode,
  FROZEN_LIMITS,
  type SourceArchiveEntry,
  assertSafeRelativePath,
  confinedTarget,
  createCapcliError,
  decodeUtf8,
  extractErrCode,
  isEnoent,
  relativePathEscapes,
  utf8Bytes,
} from "@capcli/protocol";

export type { Dirent, Stats };

export interface WrapFsErrOptions {
  readonly missingCode?: DiagnosticCode | undefined;
  readonly missingMessage?: string | undefined;
}

function missingFsError(path: string, opts?: WrapFsErrOptions): Error {
  if (opts?.missingCode !== undefined)
    return createCapcliError({ code: opts.missingCode, remedy: opts.missingMessage ?? `file not found: ${path}`, culprit: "caller" });
  return createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `file not found: ${path}; check the path exists`,
    culprit: "caller",
  });
}

function upstreamFsError(err: Error | null, path: string, code: string | undefined, opts?: WrapFsErrOptions): Error {
  if (opts?.missingCode !== undefined)
    return createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `fs error on ${path}${code !== undefined ? ` (${code})` : ""}`,
      culprit: "engine",
    });
  return createCapcliError({
    code: DiagCode.E_IO_UPSTREAM,
    remedy: `fs error on ${path}: ${err?.message ?? `fs error on ${path}`}`,
    culprit: "engine",
  });
}

export function wrapFsErr(err: Error | null, path: string, opts?: WrapFsErrOptions): Error {
  if (err !== null && err.name === "CapcliDomainError") return err;
  const c = err !== null ? extractErrCode(err) : undefined;
  if (c === "ENOSPC") return createCapcliError({ code: DiagCode.E_DISK_MARGIN, remedy: `no space: ${path}`, culprit: "engine" });
  if (c === "ELOOP")
    return createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `symlink forbidden: ${path}`, culprit: "caller" });
  if (c === "ENOENT" || c === "ENOTDIR") return missingFsError(path, opts);
  if (c === "EISDIR" && opts?.missingCode === undefined)
    return createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `not a file: ${path}; pass a regular file path`,
      culprit: "caller",
    });
  return upstreamFsError(err, path, c, opts);
}

export const fsExists: typeof nodeExistsSync = nodeExistsSync;
export const readTextFileSync = (path: string): string => nodeReadFileSync(path, "utf8");
export const readBytesFileSync = (path: string): Uint8Array => new Uint8Array(nodeReadFileSync(path));
export const readFdTextSync = (fd: number): string => nodeReadFileSync(fd, "utf8");
export const writeBytesFileSync: typeof writeFileSync = writeFileSync;
export const ensureDirSync: typeof mkdirSync = mkdirSync;
export const removeTreeSync: typeof rmSync = rmSync;
export const readDirNamesSync: typeof readdirSync = readdirSync;
export const readDirEntriesSync = (path: string, _opts?: { readonly withFileTypes: true }): Dirent[] =>
  readdirSync(path, { withFileTypes: true });
export const renamePathSync: typeof renameSync = renameSync;
export const statPathSync: typeof nodeStatSync = nodeStatSync;
export const lstatPathSync: typeof nodeLstatSync = nodeLstatSync;
export const chmodPathSync: typeof nodeChmodSync = nodeChmodSync;
export const copyFilePathSync: typeof nodeCopyFileSync = nodeCopyFileSync;
export const copyTreeSync: typeof nodeCpSync = nodeCpSync;
export const cpSync: typeof nodeCpSync = nodeCpSync;
export const makeTempDirSync: typeof nodeMkdtempSync = nodeMkdtempSync;
export const unlinkPathSync: typeof nodeUnlinkSync = nodeUnlinkSync;
export const openFdSync: typeof nodeOpenSync = nodeOpenSync;
export const closeFdSync: typeof nodeCloseSync = nodeCloseSync;
export const fsyncFdSync: typeof nodeFsyncSync = nodeFsyncSync;
export const readFdSync: typeof nodeReadSync = nodeReadSync;
export const writeFdSync: typeof nodeWriteSync = nodeWriteSync;
export const fstatFdSync: typeof nodeFstatSync = nodeFstatSync;
export const fstatSync: typeof nodeFstatSync = nodeFstatSync;
export const realpathSyncPath: typeof realpathSync = realpathSync;
export const fsConstants: typeof constants = constants;
export { constants };
export const chmodSync: typeof nodeChmodSync = nodeChmodSync;
export const closeSync: typeof nodeCloseSync = nodeCloseSync;
export const copyFileSync: typeof nodeCopyFileSync = nodeCopyFileSync;
export const existsSync: typeof nodeExistsSync = nodeExistsSync;
export const fsyncSync: typeof nodeFsyncSync = nodeFsyncSync;
export const lstatSync: typeof nodeLstatSync = nodeLstatSync;
export const mkdtempSync: typeof nodeMkdtempSync = nodeMkdtempSync;
export const openSync: typeof nodeOpenSync = nodeOpenSync;
export const readFileSync: typeof nodeReadFileSync = nodeReadFileSync;
export const readSync: typeof nodeReadSync = nodeReadSync;
export const statSync: typeof nodeStatSync = nodeStatSync;
export const unlinkSync: typeof nodeUnlinkSync = nodeUnlinkSync;
export const writeSync: typeof nodeWriteSync = nodeWriteSync;

const O_NOFOLLOW_RDONLY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const baseNameOf = (filePath: string): string => filePath.split(/[\\/]/).pop() ?? filePath;

function readFdBytes(fd: number, size: number): Uint8Array {
  const buf = new Uint8Array(size);
  let read = 0;
  while (read < size) {
    const n = nodeReadSync(fd, buf, read, size - read, read);
    if (n === 0) break;
    read += n;
  }
  return read === size ? buf : buf.subarray(0, read);
}

export function readConfinedBytes(rootDir: string, rawRelPath: string, maxBytes: number): Uint8Array {
  const target = confinedTarget(resolve(rootDir), rawRelPath);
  const fd = nodeOpenSync(target, O_NOFOLLOW_RDONLY);
  try {
    const st = nodeFstatSync(fd);
    if (!st.isFile())
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `not a regular file: ${rawRelPath}; pass a regular file path (directory, FIFO, device, and socket sources are rejected)`,
        culprit: "caller",
      });
    if (st.size > maxBytes)
      throw createCapcliError({
        code: DiagCode.E_EGRESS_OVERFLOW,
        remedy: `file ${rawRelPath} exceeds ${maxBytes} bytes`,
        culprit: "engine",
        measured: st.size,
        ceiling: maxBytes,
      });
    return readFdBytes(fd, st.size);
  } finally {
    nodeCloseSync(fd);
  }
}

export function readFileBytes(filePath: string, maxBytes: number = 64 * 1024 * 1024): Uint8Array {
  try {
    const stat = nodeLstatSync(filePath);
    if (stat.isSymbolicLink())
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `symlink forbidden: ${filePath}`, culprit: "caller" });
    if (!stat.isFile())
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `not a regular file: ${filePath}; pass a regular file path (directory, FIFO, device, and socket sources are rejected)`,
        culprit: "caller",
      });
    return readConfinedBytes(dirname(filePath), baseNameOf(filePath), maxBytes);
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, filePath);
  }
}

export function readOptionalTextFile(filePath: string): string | null {
  try {
    return decodeUtf8(readConfinedBytes(dirname(filePath), baseNameOf(filePath), 64 * 1024 * 1024));
  } catch (err) {
    if (isEnoent(err instanceof Error ? err : null)) return null;
    throw err;
  }
}

export function readPayloadFileSafe(rawPath: string, worktreeDir: string): string {
  try {
    return decodeUtf8(readConfinedBytes(worktreeDir, assertSafeRelativePath(rawPath), FROZEN_LIMITS.MAX_RPC_BYTES));
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, rawPath);
  }
}

export function readWorktreeBlobSafe(rawPath: string, worktreeDir: string): Uint8Array {
  try {
    const clean = assertSafeRelativePath(rawPath);
    if (clean === ".capcli" || clean.startsWith(".capcli/"))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `blob source ${JSON.stringify(rawPath)} is under .capcli and is rejected`,
        culprit: "caller",
      });
    const realBase = realpathSync(worktreeDir);
    const realTarget = realpathSync(join(realBase, clean));
    if (relativePathEscapes(relative(realBase, realTarget), false))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `blob source ${JSON.stringify(rawPath)} escapes the workspace`,
        culprit: "caller",
      });
    return readConfinedBytes(worktreeDir, clean, FROZEN_LIMITS.MAX_RPC_BYTES);
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, rawPath);
  }
}

export function fileExists(filePath: string): boolean {
  try {
    const fd = nodeOpenSync(filePath, O_NOFOLLOW_RDONLY);
    nodeCloseSync(fd);
    return true;
  } catch (err) {
    return !isEnoent(err instanceof Error ? err : null);
  }
}

export const pathExists: typeof nodeExistsSync = nodeExistsSync;

export function resolveCanonicalPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch (err) {
    if (isEnoent(err instanceof Error ? err : null)) return resolve(filePath);
    throw wrapFsErr(err instanceof Error ? err : null, filePath);
  }
}

export function isPathInsideDir(candidatePath: string, rootDir: string): boolean {
  try {
    return !relativePathEscapes(relative(realpathSync(rootDir), realpathSync(candidatePath)), false);
  } catch {
    return false;
  }
}

export function relativizeWorkspacePath(workspaceDir: string, target: string, opts?: { readonly realpathBase?: boolean }): string {
  if (!isAbsolute(target)) return target;
  let base = workspaceDir;
  if (opts?.realpathBase === true) {
    try {
      base = realpathSync(workspaceDir);
    } catch {
      return target;
    }
    const rel = relative(base, target);
    return rel.length > 0 && !relativePathEscapes(rel, false) ? rel : target;
  }
  const rel = relative(resolve(workspaceDir), resolve(target));
  return rel.length > 0 && !relativePathEscapes(rel, false) ? rel : target;
}

export function pkgRootFromEntry(entryPath: string, pkgName: string): string | null {
  let dir = dirname(entryPath);
  for (;;) {
    const manifestPath = join(dir, "package.json");
    if (nodeExistsSync(manifestPath)) {
      const match = /"name"\s*:\s*"([^"]+)"/.exec(nodeReadFileSync(manifestPath, "utf8"));
      if (match?.[1] === pkgName) return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function unlinkFile(filePath: string): void {
  try {
    nodeUnlinkSync(filePath);
  } catch (err) {
    if (!isEnoent(err instanceof Error ? err : null)) throw err;
  }
}

export function readFileSize(filePath: string): number {
  try {
    return nodeStatSync(filePath).size;
  } catch (err) {
    if (isEnoent(err instanceof Error ? err : null)) return 0;
    throw err;
  }
}

export function readFreeDiskPct(path: string): number {
  let probe = resolve(path);
  for (;;) {
    if (fileExists(probe)) break;
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const st = statfsSync(probe);
  return st.blocks === 0 ? 0 : (Number(st.bavail) / Number(st.blocks)) * 100;
}

export function walkDirEntries(
  rootDir: string,
  opts?: { readonly skipDirs?: ReadonlySet<string>; readonly maxFiles?: number; readonly maxBytes?: number },
): readonly SourceArchiveEntry[] {
  const skip = opts?.skipDirs ?? ARCHIVE_LIMITS.SKIP_DIRS;
  const maxFiles = opts?.maxFiles ?? ARCHIVE_LIMITS.MAX_FILES;
  const maxBytes = opts?.maxBytes ?? ARCHIVE_LIMITS.MAX_BYTES;
  const root = resolve(rootDir);
  const out: SourceArchiveEntry[] = [];
  let totalBytes = 0;
  const lstatSafe = (p: string): Stats | null => {
    try {
      return nodeLstatSync(p);
    } catch (err) {
      if (isEnoent(err instanceof Error ? err : null)) return null;
      throw err;
    }
  };
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (out.length >= maxFiles) return;
      const abs = `${dir}/${name}`;
      const relPath = rel.length === 0 ? name : `${rel}/${name}`;
      const st = lstatSafe(abs);
      if (st === null || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (!skip.has(name)) walk(abs, relPath);
        continue;
      }
      if (!st.isFile()) continue;
      const bytes = readConfinedBytes(root, relPath, maxBytes);
      totalBytes += bytes.byteLength;
      if (totalBytes > maxBytes)
        throw createCapcliError({ code: DiagCode.E_EGRESS_OVERFLOW, remedy: `archive walk exceeded ${maxBytes} bytes`, culprit: "engine" });
      out.push({ path: assertSafeRelativePath(relPath), bytes });
    }
  };
  walk(root, "");
  return out;
}

const O_ATOMIC_CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const O_DIR_RDONLY = constants.O_RDONLY | constants.O_DIRECTORY;
const PRIVATE_PATH_RE = /(?:^|\/)private(?:\/|$)|\.(?:key|db)$/;

export const privateAwareFileMode = (filePath: string): number => (PRIVATE_PATH_RE.test(filePath) ? 0o600 : 0o644);
const privateAwareDirMode = (filePath: string): number => (PRIVATE_PATH_RE.test(filePath) ? 0o700 : 0o755);

function fsyncDirSync(dir: string): void {
  const fd = nodeOpenSync(dir, O_DIR_RDONLY);
  try {
    nodeFsyncSync(fd);
  } finally {
    nodeCloseSync(fd);
  }
}

function assertRegularOrMissing(filePath: string): void {
  try {
    const fd = nodeOpenSync(filePath, O_NOFOLLOW_RDONLY);
    try {
      if (!nodeFstatSync(fd).isFile())
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `refusing to overwrite non-regular file ${filePath}`,
          culprit: "engine",
        });
    } finally {
      nodeCloseSync(fd);
    }
  } catch (err) {
    if (!isEnoent(err instanceof Error ? err : null)) throw err;
  }
}

export interface AtomicWriteOptions {
  readonly mode?: number | undefined;
  readonly dirMode?: number | undefined;
}

export function writeAtomicBytes(filePath: string, bytes: Uint8Array, opts?: AtomicWriteOptions): void {
  const target = resolve(filePath);
  mkdirSync(dirname(target), { recursive: true, mode: opts?.dirMode ?? 0o700 });
  assertRegularOrMissing(target);
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  const fd = nodeOpenSync(tmp, O_ATOMIC_CREATE, opts?.mode ?? 0o600);
  try {
    let written = 0;
    while (written < bytes.byteLength) written += nodeWriteSync(fd, bytes, written, bytes.byteLength - written);
    nodeFsyncSync(fd);
  } finally {
    nodeCloseSync(fd);
  }
  try {
    renameSync(tmp, target);
    fsyncDirSync(dirname(target));
  } catch (err) {
    try {
      nodeUnlinkSync(tmp);
    } catch (cleanupErr) {
      if (!isEnoent(cleanupErr instanceof Error ? cleanupErr : null))
        process.stderr.write(`${JSON.stringify({ event: "tmp_unlink_error", path: tmp })}\n`);
    }
    throw err;
  }
}

export function writeBinaryFile(outPath: string, bytes: Uint8Array): void {
  writeAtomicBytes(outPath, bytes, { mode: privateAwareFileMode(outPath), dirMode: privateAwareDirMode(outPath) });
}

export function writeTextFile(filePath: string, content: string): void {
  writeBinaryFile(filePath, utf8Bytes(content));
}

export const skillMdPath = (workspaceDir: string): string => `${workspaceDir}/SKILL.md`;

export function writeSkillMdFile(workspaceDir: string, content: string): void {
  writeTextFile(skillMdPath(workspaceDir), content);
}

export const writeSecretFile = (filePath: string, content: string): void =>
  writeAtomicBytes(filePath, utf8Bytes(content), { mode: 0o600, dirMode: 0o700 });
