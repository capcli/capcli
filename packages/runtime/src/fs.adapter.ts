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
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  DiagCode,
  type DiagnosticCode,
  assertSafeRelativePath,
  createCapcliError,
  decodeUtf8,
  extractErrCode,
  isEnoent,
  utf8Bytes,
} from "@capcli/protocol";

const IS_WIN32 = process.platform === "win32";

/** True when `rel` (a path.relative result) points outside its base. */
const relEscapes = (rel: string, allowEqual: boolean): boolean =>
  rel === "" ? !allowEqual : rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/**
 * Reject relative paths Windows would reinterpret: `:` opens an NTFS
 * alternate data stream, trailing dots are stripped, and reserved device
 * names (CON, NUL, ...) do not name regular files.
 */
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

/** Native-separator confined join: posix relative path in, native path out. */
function confinedJoin(rootDir: string, rawRelPath: string): string {
  const clean = assertSafeRelativePath(rawRelPath);
  assertWindowsSafeRelative(clean, rawRelPath);
  const root = resolve(rootDir);
  const target = join(root, clean);
  if (relEscapes(relative(root, target), false))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `path escapes confinement ${rawRelPath}`, culprit: "engine" });
  return target;
}

/** Cohesive stat snapshot; raw node Stats never crosses the runtime seam. */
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

export { existsSync };

export function readTextFile(path: string): string {
  return readFileSync(path, "utf8");
}

export function readBytesFile(path: string): Uint8Array {
  return new Uint8Array(readFileSync(path));
}

export function ensureDir(path: string, opts?: { readonly mode?: number | undefined }): void {
  mkdirSync(path, { recursive: true, ...(opts?.mode !== undefined ? { mode: opts.mode } : {}) });
}

export function removeTree(path: string): void {
  // maxRetries covers transient Windows EBUSY/EPERM (open handles, AV scans).
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

const sleepSyncMs = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Rename, retrying transient Windows sharing violations (EBUSY/EPERM/EACCES). */
function renameWithRetry(fromPath: string, toPath: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(fromPath, toPath);
      return;
    } catch (err) {
      const code = extractErrCode(err instanceof Error ? err : null);
      if (!IS_WIN32 || attempt >= 10 || (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES")) throw err;
      sleepSyncMs(25);
    }
  }
}

export function rename(fromPath: string, toPath: string): void {
  renameWithRetry(fromPath, toPath);
}

/**
 * POSIX mode set. On Windows there are no POSIX modes — access is governed
 * by NTFS ACLs, and chmod only toggles the read-only attribute — so this is
 * a no-op there and confers no 0600-style protection.
 */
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

export { mkdtempSync, readdirSync };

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

/**
 * Depth-first sorted walk; symlinks are reported, never followed.
 * Return false from visit to stop the walk early.
 */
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
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(absPath);
      } catch (err) {
        if (isEnoent(err instanceof Error ? err : null)) continue;
        throw err;
      }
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
const baseNameOf = (filePath: string): string => filePath.split(/[\\/]/).pop() ?? filePath;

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

export function readConfinedBytes(rootDir: string, rawRelPath: string, maxBytes: number): Uint8Array {
  const target = confinedJoin(rootDir, rawRelPath);
  // Explicit lstat/realpath checks: O_NOFOLLOW is a no-op on Windows, so the
  // flag alone does not reject symlinks or junction escapes there.
  try {
    if (lstatSync(target).isSymbolicLink())
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `symlink forbidden: ${rawRelPath}`, culprit: "caller" });
    if (relEscapes(relative(realpathSync(resolve(rootDir)), realpathSync(target)), false))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `path escapes confinement via symlink: ${rawRelPath}`,
        culprit: "caller",
      });
  } catch (err) {
    if (!isEnoent(err instanceof Error ? err : null)) throw err;
  }
  const fd = openSync(target, O_NOFOLLOW_RDONLY);
  try {
    const st = fstatSync(fd);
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
    closeSync(fd);
  }
}

function assertRegularFile(filePath: string, nonRegularRemedy: string, culprit: "caller" | "engine"): void {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink())
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `symlink forbidden: ${filePath}`, culprit: "caller" });
  if (!st.isFile()) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: nonRegularRemedy, culprit });
}

export function readFileBytes(filePath: string, maxBytes: number = 64 * 1024 * 1024): Uint8Array {
  try {
    assertRegularFile(
      filePath,
      `not a regular file: ${filePath}; pass a regular file path (directory, FIFO, device, and socket sources are rejected)`,
      "caller",
    );
    return readConfinedBytes(dirname(filePath), baseNameOf(filePath), maxBytes);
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
    return decodeUtf8(readConfinedBytes(dirname(filePath), baseNameOf(filePath), 64 * 1024 * 1024));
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
  try {
    unlinkSync(filePath);
  } catch (err) {
    if (!isEnoent(err instanceof Error ? err : null)) throw err;
  }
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
  // Windows cannot fsync a directory handle (EPERM); the file fsync before
  // rename is the durability floor there. POSIX keeps the directory fsync.
  if (IS_WIN32) return;
  const fd = openSync(dir, O_DIR_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function assertRegularOrMissing(filePath: string): void {
  // lstat, not open(O_NOFOLLOW): O_NOFOLLOW is a no-op on Windows, where
  // opening a symlink/junction would silently follow it.
  try {
    assertRegularFile(filePath, `refusing to overwrite non-regular file ${filePath}`, "engine");
  } catch (err) {
    if (isEnoent(err instanceof Error ? err : null)) return;
    throw err;
  }
}

export interface AtomicWriteOptions {
  readonly mode: number;
  readonly dirMode?: number | undefined;
}

/**
 * fchmod the still-empty fd, write all bytes, fsync, close. umask can only
 * strip bits at open(); fchmod before any bytes exist so the exact mode
 * holds with no content TOCTOU window. On Windows `mode` is not enforced
 * (NTFS ACLs govern access; no 0600-style protection is claimed) and fchmod
 * is skipped so it cannot toggle the read-only attribute.
 */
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

/**
 * Atomic replace: temp file is created with `mode` at open() time, before any
 * bytes are written, so private contents never exist at a looser mode
 * (no write-then-chmod TOCTOU window). The mode guarantee is POSIX-only;
 * on Windows the file inherits directory ACLs.
 */
export function writeAtomicBytes(filePath: string, bytes: Uint8Array, opts: AtomicWriteOptions): void {
  const target = resolve(filePath);
  mkdirSync(dirname(target), { recursive: true, mode: opts.dirMode ?? 0o700 });
  assertRegularOrMissing(target);
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  writeBytesFsyncClose(openSync(tmp, O_ATOMIC_CREATE, opts.mode), bytes, opts.mode);
  try {
    renameWithRetry(tmp, target);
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

/** Append bytes with fsync, creating the file at mode 0600 (POSIX) when absent. Quarantine NDJSON sink. */
export function appendBytesFile(filePath: string, bytes: Uint8Array): void {
  mkdirSync(dirname(resolve(filePath)), { recursive: true, mode: 0o700 });
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW;
  writeBytesFsyncClose(openSync(filePath, flags, 0o600), bytes, 0o600);
}

export function appendTextFile(filePath: string, content: string): void {
  appendBytesFile(filePath, utf8Bytes(content));
}

export function writeBinaryFile(outPath: string, bytes: Uint8Array): void {
  writeAtomicBytes(outPath, bytes, { mode: privateAwareFileMode(outPath), dirMode: privateAwareDirMode(outPath) });
}

export function writeTextFile(filePath: string, content: string): void {
  writeBinaryFile(filePath, utf8Bytes(content));
}

/** Create-only write: fails if the file exists; mode is set at open() time (POSIX). */
export function writeNewFile(filePath: string, data: string | Uint8Array, opts: { readonly mode: number }): void {
  const bytes = typeof data === "string" ? utf8Bytes(data) : data;
  writeBytesFsyncClose(openSync(filePath, O_ATOMIC_CREATE, opts.mode), bytes, opts.mode);
}

/** Truncate-and-rewrite in place with fsync (WAL sidecar style), mode at open() (POSIX). */
export function overwriteFileBytes(filePath: string, bytes: Uint8Array, opts: { readonly mode: number }): void {
  assertRegularOrMissing(filePath);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
  writeBytesFsyncClose(openSync(filePath, flags, opts.mode), bytes, opts.mode);
}

export interface ConfinedWriteOptions {
  readonly mode?: number | undefined;
  readonly dirMode?: number | undefined;
}

export function writeConfinedFile(rootDir: string, rawRelPath: string, bytes: Uint8Array, opts?: ConfinedWriteOptions): void {
  const target = confinedJoin(rootDir, rawRelPath);
  try {
    assertNoSymlinkEscape(target, realpathSync(resolve(rootDir)), rawRelPath);
  } catch (err) {
    if (!isEnoent(err instanceof Error ? err : null)) throw err;
  }
  writeAtomicBytes(target, bytes, { mode: opts?.mode ?? 0o600, dirMode: opts?.dirMode ?? 0o700 });
}

function assertNoSymlinkEscape(target: string, realBase: string, rawPath: string): void {
  for (let probe = target; ; ) {
    try {
      if (relEscapes(relative(realBase, realpathSync(probe)), true))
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

export function writeConfinedClientFile(rawPath: string, bytes: Uint8Array, baseDir: string, opts?: ConfinedWriteOptions): void {
  const clean = assertSafeRelativePath(rawPath);
  assertWindowsSafeRelative(clean, rawPath);
  const realBase = realpathSync(baseDir);
  const target = resolve(realBase, clean);
  if (relEscapes(relative(realBase, target), false))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `client output path escapes workspace: ${rawPath}`,
      culprit: "caller",
    });
  assertNoSymlinkEscape(target, realBase, rawPath);
  writeAtomicBytes(target, bytes, { mode: opts?.mode ?? 0o644, dirMode: opts?.dirMode ?? 0o755 });
}

/**
 * Private key custody check. POSIX: regular file, owned by the current
 * user, mode 0600 or stricter. Windows has no POSIX modes or uids — stat
 * reports a synthetic 0666 and access is governed by NTFS ACLs — so only
 * the regular-file / not-a-symlink shape is enforced there; no 0600-style
 * protection is claimed on Windows.
 */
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
