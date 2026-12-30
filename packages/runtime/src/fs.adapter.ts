import {
  constants,
  type BigIntStats,
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  statfsSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
  DiagCode,
  type DiagnosticCode,
  assertByteCapCore,
  assertSafeRelativePath,
  createCapcliError,
  decodeUtf8,
  extractErrCode,
  ignoreEnoentCore,
  isEnoent,
  relativePathEscapes,
  retryOnWindowsBusyCore,
  utf8Bytes,
} from "@capcli/protocol";
import type { SleepSyncFn } from "./runtime.types.js";

const IS_WIN32 = process.platform === "win32";

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function assertWindowsSafeRelative(clean: string, rawRelPath: string): void {
  if (!IS_WIN32) return;
  const unsafe = clean.split("/").some((seg) => seg.includes(":") || seg.endsWith(".") || WINDOWS_RESERVED_RE.test(seg));
  if (unsafe)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unsafe relative path ${JSON.stringify(rawRelPath)}`,
      culprit: "caller",
    });
}

function confinedJoin(rootDir: string, rawRelPath: string): string {
  const clean = assertSafeRelativePath(rawRelPath);
  assertWindowsSafeRelative(clean, rawRelPath);
  const root = resolve(rootDir);
  const target = join(root, clean);
  if (relativePathEscapes(relative(root, target), false))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `path escapes confinement ${rawRelPath}`, culprit: "engine" });
  return target;
}

export interface FileStat {
  readonly size: number;
  readonly mode: number;
  readonly uid: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly mtimeNs: bigint;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
  readonly isSocket: boolean;
}

export interface DirEntry {
  readonly name: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}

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

function toFileStat(st: BigIntStats): FileStat {
  return {
    size: Number(st.size),
    mode: Number(st.mode),
    uid: Number(st.uid),
    ino: Number(st.ino),
    mtimeMs: Number(st.mtimeMs),
    mtimeNs: st.mtimeNs,
    isFile: st.isFile(),
    isDirectory: st.isDirectory(),
    isSymbolicLink: st.isSymbolicLink(),
    isSocket: st.isSocket(),
  };
}

export function stat(path: string): FileStat {
  return toFileStat(statSync(path, { bigint: true }));
}

export function lstat(path: string): FileStat {
  return toFileStat(lstatSync(path, { bigint: true }));
}

export { existsSync, mkdtempSync, readdirSync };

export function makeSocketSafeTempDir(prefix: string, shortPrefix: string): string {
  const socketPathFits = (dir: string): boolean => join(dir, ".capcli", "public", "capcli.sock").length <= 100;
  if (socketPathFits(join(tmpdir(), `${prefix}XXXXXX`))) return mkdtempSync(join(tmpdir(), prefix));
  if (socketPathFits(join(tmpdir(), `${shortPrefix}XXXXXX`)) || process.platform === "win32")
    return mkdtempSync(join(tmpdir(), shortPrefix));
  return mkdtempSync(`/tmp/${shortPrefix}`);
}

export function readTextFile(path: string): string {
  return readFileSync(path, "utf8");
}

export function ensureDir(path: string, opts?: { readonly mode?: number | undefined }): void {
  try {
    if (lstatSync(path).isDirectory()) return;
  } catch (err) {
    if (extractErrCode(err) !== "ENOENT") throw err;
  }
  mkdirSync(path, { recursive: true, ...(opts?.mode !== undefined ? { mode: opts.mode } : {}) });
}

export function removeTree(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function renameWithRetry(sleepSync: SleepSyncFn, fromPath: string, toPath: string): void {
  retryOnWindowsBusyCore(() => renameSync(fromPath, toPath), sleepSync, IS_WIN32);
}

export function renameWithDeps(sleepSync: SleepSyncFn, fromPath: string, toPath: string): void {
  renameWithRetry(sleepSync, fromPath, toPath);
}

export function chmodPath(path: string, mode: number): void {
  if (IS_WIN32) return;
  chmodSync(path, mode);
}

export function copyFile(fromPath: string, toPath: string): void {
  copyFileSync(fromPath, toPath);
}

export function cpTree(fromPath: string, toPath: string, opts?: { readonly dereference?: boolean | undefined }): void {
  cpSync(fromPath, toPath, { recursive: true, dereference: opts?.dereference === true });
}

export function readDirEntries(path: string): readonly DirEntry[] {
  return readdirSync(path, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    isFile: entry.isFile(),
    isDirectory: entry.isDirectory(),
    isSymbolicLink: entry.isSymbolicLink(),
  }));
}

export function listDir(path: string): readonly string[] {
  return existsSync(path) ? readdirSync(path) : [];
}

function walkEntryKind(st: {
  readonly isSymbolicLink: () => boolean;
  readonly isDirectory: () => boolean;
  readonly isFile: () => boolean;
}): WalkDirEntry["kind"] {
  if (st.isSymbolicLink()) return "symlink";
  if (st.isDirectory()) return "directory";
  return st.isFile() ? "file" : "other";
}

export interface WalkDirEntry {
  readonly relPath: string;
  readonly absPath: string;
  readonly name: string;
  readonly kind: "file" | "directory" | "symlink" | "other";
}

export function walkDir(
  rootDir: string,
  visit: (entry: WalkDirEntry) => boolean | undefined,
  opts?: { readonly skipDirs?: ReadonlySet<string> | undefined },
): void {
  const root = resolve(rootDir);
  const walk = (dir: string, rel: string): boolean => {
    for (const name of readdirSync(dir).sort()) {
      const absPath = join(dir, name);
      const relPath = rel.length === 0 ? name : `${rel}/${name}`;
      const st = ignoreEnoentCore(() => lstatSync(absPath));
      if (st === undefined) continue;
      const kind = walkEntryKind(st);
      if (visit({ relPath, absPath, name, kind }) === false) return false;
      if (kind === "directory" && opts?.skipDirs?.has(name) !== true) {
        if (!walk(absPath, relPath)) return false;
      }
    }
    return true;
  };
  walk(root, "");
}

const O_NOFOLLOW_RDONLY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const DEFAULT_READ_MAX_BYTES = 64 * 1024 * 1024;

export interface ReadFileBytesOptions {
  readonly noFollow?: boolean | undefined;
  readonly maxBytes?: number | undefined;
}

function readFdBytes(fd: number, size: number): Uint8Array {
  const buf = new Uint8Array(size);
  let read = 0;
  while (read < size) {
    const n = readSync(fd, buf, read, size - read, read);
    if (n === 0) break;
    read += n;
  }
  return read === size ? buf : buf.subarray(0, read);
}

function readRegularFileBytes(filePath: string, displayPath: string, noFollow: boolean, maxBytes: number): Uint8Array {
  assertByteCapCore(maxBytes, "file read");
  if (noFollow && lstatSync(filePath).isSymbolicLink())
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `symlink forbidden: ${displayPath}`, culprit: "caller" });
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (noFollow ? constants.O_NOFOLLOW : 0);
  const fd = openSync(filePath, flags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile())
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `not a regular file: ${displayPath}; pass a regular file path (directory, FIFO, device, and socket sources are rejected)`,
        culprit: "caller",
      });
    if (st.size > maxBytes)
      throw createCapcliError({
        code: DiagCode.E_EGRESS_OVERFLOW,
        remedy: `file ${displayPath} exceeds ${maxBytes} bytes`,
        culprit: "engine",
        measured: st.size,
        ceiling: maxBytes,
      });
    return readFdBytes(fd, st.size);
  } finally {
    closeSync(fd);
  }
}

export function readConfinedBytes(rootDir: string, rawRelPath: string, maxBytes: number): Uint8Array {
  const target = confinedJoin(rootDir, rawRelPath);
  ignoreEnoentCore(() => {
    if (lstatSync(target).isSymbolicLink())
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `symlink forbidden: ${rawRelPath}`, culprit: "caller" });
    if (relativePathEscapes(relative(realpathSync(resolve(rootDir)), realpathSync(target)), false))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `path escapes confinement via symlink: ${rawRelPath}`,
        culprit: "caller",
      });
  });
  return readRegularFileBytes(target, rawRelPath, true, maxBytes);
}

function assertRegularFile(filePath: string, nonRegularRemedy: string, culprit: "caller" | "engine"): void {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink())
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `symlink forbidden: ${filePath}`, culprit: "caller" });
  if (!st.isFile()) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: nonRegularRemedy, culprit });
}

export function readFileBytes(filePath: string, opts?: ReadFileBytesOptions): Uint8Array {
  try {
    return readRegularFileBytes(filePath, filePath, opts?.noFollow !== false, opts?.maxBytes ?? DEFAULT_READ_MAX_BYTES);
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, filePath);
  }
}

export function readFileRange(filePath: string, offset: number, length: number): Uint8Array {
  const fd = openSync(filePath, constants.O_RDONLY);
  try {
    const buf = new Uint8Array(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buf, read, length - read, offset + read);
      if (n === 0) break;
      read += n;
    }
    return read === length ? buf : buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

export function readOptionalTextFile(filePath: string): string | null {
  try {
    return decodeUtf8(readRegularFileBytes(filePath, filePath, true, DEFAULT_READ_MAX_BYTES));
  } catch (err) {
    if (isEnoent(err instanceof Error ? err : null)) return null;
    throw err;
  }
}

export function fileExists(filePath: string): boolean {
  try {
    const fd = openSync(filePath, O_NOFOLLOW_RDONLY);
    closeSync(fd);
    return true;
  } catch (err) {
    return !isEnoent(err instanceof Error ? err : null);
  }
}

export function resolveCanonicalPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch (err) {
    if (isEnoent(err instanceof Error ? err : null)) return resolve(filePath);
    throw wrapFsErr(err instanceof Error ? err : null, filePath);
  }
}

export function unlinkFile(filePath: string): void {
  ignoreEnoentCore(() => unlinkSync(filePath));
}

export function readFileSize(filePath: string): number {
  try {
    return statSync(filePath).size;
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

const O_ATOMIC_CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const O_DIR_RDONLY = constants.O_RDONLY | constants.O_DIRECTORY;
const PRIVATE_PATH_RE = /(?:^|[\\/])private(?:[\\/]|$)|\.(?:key|db)$/;

export const privateAwareFileMode: (filePath: string) => number = (filePath) => (PRIVATE_PATH_RE.test(filePath) ? 0o600 : 0o644);
const privateAwareDirMode = (filePath: string): number => (PRIVATE_PATH_RE.test(filePath) ? 0o700 : 0o755);

function fsyncDirSync(dir: string): void {
  if (IS_WIN32) return;
  const fd = openSync(dir, O_DIR_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function assertRegularOrMissing(filePath: string): void {
  ignoreEnoentCore(() => assertRegularFile(filePath, `refusing to overwrite non-regular file ${filePath}`, "engine"));
}

export interface AtomicWriteOptions {
  readonly mode: number;
  readonly dirMode?: number | undefined;
}

function writeBytesFsyncClose(fd: number, bytes: Uint8Array, mode: number): void {
  try {
    if (!IS_WIN32) fchmodSync(fd, mode);
    let written = 0;
    while (written < bytes.byteLength) written += writeSync(fd, bytes, written, bytes.byteLength - written);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function writeAtomicBytesWithDeps(sleepSync: SleepSyncFn, filePath: string, bytes: Uint8Array, opts: AtomicWriteOptions): void {
  const target = resolve(filePath);
  ensureDir(dirname(target), { mode: opts.dirMode ?? 0o700 });
  assertRegularOrMissing(target);
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  writeBytesFsyncClose(openSync(tmp, O_ATOMIC_CREATE, opts.mode), bytes, opts.mode);
  try {
    renameWithRetry(sleepSync, tmp, target);
    fsyncDirSync(dirname(target));
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch (cleanupErr) {
      if (!isEnoent(cleanupErr instanceof Error ? cleanupErr : null))
        process.stderr.write(`${JSON.stringify({ event: "tmp_unlink_error", path: tmp })}\n`);
    }
    throw err;
  }
}

export function appendBytesFile(filePath: string, bytes: Uint8Array): void {
  ensureDir(dirname(resolve(filePath)), { mode: 0o700 });
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW;
  writeBytesFsyncClose(openSync(filePath, flags, 0o600), bytes, 0o600);
}

export function appendTextFile(filePath: string, content: string): void {
  appendBytesFile(filePath, utf8Bytes(content));
}

export function writeBinaryFileWithDeps(sleepSync: SleepSyncFn, outPath: string, bytes: Uint8Array): void {
  writeAtomicBytesWithDeps(sleepSync, outPath, bytes, { mode: privateAwareFileMode(outPath), dirMode: privateAwareDirMode(outPath) });
}

export function writeTextFileWithDeps(sleepSync: SleepSyncFn, filePath: string, content: string): void {
  writeBinaryFileWithDeps(sleepSync, filePath, utf8Bytes(content));
}

export function writeNewFile(filePath: string, data: string | Uint8Array, opts: { readonly mode: number }): void {
  const bytes = typeof data === "string" ? utf8Bytes(data) : data;
  writeBytesFsyncClose(openSync(filePath, O_ATOMIC_CREATE, opts.mode), bytes, opts.mode);
}

export function overwriteFileBytes(filePath: string, bytes: Uint8Array, opts: { readonly mode: number }): void {
  assertRegularOrMissing(filePath);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
  writeBytesFsyncClose(openSync(filePath, flags, opts.mode), bytes, opts.mode);
}

export interface ConfinedWriteOptions {
  readonly mode?: number | undefined;
  readonly dirMode?: number | undefined;
}

export function writeConfinedFileWithDeps(
  sleepSync: SleepSyncFn,
  rootDir: string,
  rawRelPath: string,
  bytes: Uint8Array,
  opts?: ConfinedWriteOptions,
): void {
  const target = confinedJoin(rootDir, rawRelPath);
  ignoreEnoentCore(() => assertNoSymlinkEscape(target, realpathSync(resolve(rootDir)), rawRelPath));
  writeAtomicBytesWithDeps(sleepSync, target, bytes, { mode: opts?.mode ?? 0o600, dirMode: opts?.dirMode ?? 0o700 });
}

function assertNoSymlinkEscape(target: string, realBase: string, rawPath: string): void {
  for (let probe = target; ; ) {
    try {
      if (relativePathEscapes(relative(realBase, realpathSync(probe)), true))
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `client output path escapes workspace via symlink: ${rawPath}`,
          culprit: "caller",
        });
      break;
    } catch (err) {
      if (extractErrCode(err instanceof Error ? err : undefined) !== "ENOENT") throw err;
      try {
        lstatSync(probe);
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `dangling symlink at output path: ${rawPath}`,
          culprit: "caller",
        });
      } catch (linkErr) {
        if (extractErrCode(linkErr instanceof Error ? linkErr : undefined) !== "ENOENT") throw linkErr;
      }
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
}

export function writeConfinedClientFileWithDeps(
  sleepSync: SleepSyncFn,
  rawPath: string,
  bytes: Uint8Array,
  baseDir: string,
  opts?: ConfinedWriteOptions,
): void {
  const clean = assertSafeRelativePath(rawPath);
  assertWindowsSafeRelative(clean, rawPath);
  const realBase = realpathSync(baseDir);
  const target = resolve(realBase, clean);
  if (relativePathEscapes(relative(realBase, target), false))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `client output path escapes workspace: ${rawPath}`,
      culprit: "caller",
    });
  assertNoSymlinkEscape(target, realBase, rawPath);
  writeAtomicBytesWithDeps(sleepSync, target, bytes, { mode: opts?.mode ?? 0o644, dirMode: opts?.dirMode ?? 0o755 });
}

export function assertPrivateKeyFileMode(keyPath: string, label: string): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(keyPath);
  } catch {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${label} not found: ${keyPath}`, culprit: "caller" });
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : st.uid;
  const mode = st.mode & 0o777;
  if (!st.isFile() || st.isSymbolicLink() || (!IS_WIN32 && st.uid !== uid)) {
    throw createCapcliError({
      code: DiagCode.E_PERMISSION_DENIED,
      remedy: `${label} must be a regular file owned by the current user: ${keyPath}`,
      culprit: "caller",
    });
  }
  if (!IS_WIN32 && (mode & 0o077) !== 0) {
    throw createCapcliError({
      code: DiagCode.E_PERMISSION_DENIED,
      remedy: `${label} ${keyPath} must be mode 0600 or stricter (found 0${mode.toString(8)}); run: chmod 600 ${keyPath}`,
      culprit: "caller",
    });
  }
}
