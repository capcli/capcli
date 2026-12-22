import {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { FROZEN_LIMITS, assertSafeRelativePath, createCapcliError, extractErrCode } from "@capcli/protocol";

const O_NOFOLLOW_RDONLY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const O_ATOMIC_CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const O_DIR_RDONLY = constants.O_RDONLY | constants.O_DIRECTORY;
const PRIVATE_PATH_RE = /(?:^|\/)private(?:\/|$)|\.(?:key|db)$/;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const enc = new TextEncoder();

const isEnoent = (err: Error | null): boolean => {
  const c = err !== null ? extractErrCode(err) : undefined;
  return c === "ENOENT" || c === "ENOTDIR";
};

const wrapFsErr = (err: Error | null, path: string): Error => {
  if (err !== null && err.name === "CapcliDomainError") return err;
  const c = err !== null ? extractErrCode(err) : undefined;
  if (c === "ENOSPC") return createCapcliError("E_DISK_MARGIN", `no space: ${path}`, "engine");
  if (c === "ELOOP") return createCapcliError("E_CONTRACT_VIOLATION", `symlink forbidden: ${path}`, "caller");
  if (c === "ENOENT" || c === "ENOTDIR")
    return createCapcliError("E_CONTRACT_VIOLATION", `file not found: ${path}; check the path exists`, "caller");
  if (c === "EISDIR") return createCapcliError("E_CONTRACT_VIOLATION", `not a file: ${path}; pass a regular file path`, "caller");
  return createCapcliError("E_IO_UPSTREAM", `fs error on ${path}: ${err?.message ?? `fs error on ${path}`}`, "engine");
};

function fsyncDirSync(dir: string): void {
  const fd = openSync(dir, O_DIR_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function assertRegularOrMissing(filePath: string): void {
  try {
    const fd = openSync(filePath, O_NOFOLLOW_RDONLY);
    try {
      if (!fstatSync(fd).isFile())
        throw createCapcliError("E_CONTRACT_VIOLATION", `refusing to overwrite non-regular file ${filePath}`, "engine");
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (!isEnoent(err instanceof Error ? err : null)) throw err;
  }
}

export function writeAtomicBytes(filePath: string, bytes: Uint8Array, fileMode = 0o644, dirMode = 0o755): void {
  const target = resolve(filePath);
  mkdirSync(dirname(target), { recursive: true, mode: dirMode });
  assertRegularOrMissing(target);
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  const fd = openSync(tmp, O_ATOMIC_CREATE, fileMode);
  try {
    let written = 0;
    while (written < bytes.byteLength) written += writeSync(fd, bytes, written, bytes.byteLength - written);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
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

const modeFor = (filePath: string): number => (PRIVATE_PATH_RE.test(filePath) ? 0o600 : 0o644);
const dirModeFor = (filePath: string): number => (PRIVATE_PATH_RE.test(filePath) ? 0o700 : 0o755);

export function writeBinaryFile(outPath: string, bytes: Uint8Array): void {
  writeAtomicBytes(outPath, bytes, modeFor(outPath), dirModeFor(outPath));
}

export function writeTextFileValue(filePath: string, content: string): void {
  writeBinaryFile(filePath, enc.encode(content));
}

export const writeSecretFile = (filePath: string, content: string): void => writeAtomicBytes(filePath, enc.encode(content), 0o600, 0o700);

function confinedTarget(rootDir: string, rawRelPath: string): string {
  const clean = assertSafeRelativePath(rawRelPath);
  const root = resolve(rootDir);
  const target = resolve(root, clean);
  const rel = relative(root, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel))
    throw createCapcliError("E_CONTRACT_VIOLATION", `path escapes confinement ${rawRelPath}`, "engine");
  return target;
}

export function readConfinedBytes(rootDir: string, rawRelPath: string, maxBytes: number): Uint8Array {
  const target = confinedTarget(rootDir, rawRelPath);
  const fd = openSync(target, O_NOFOLLOW_RDONLY);
  try {
    const st = fstatSync(fd);
    if (!st.isFile())
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        `not a regular file: ${rawRelPath}; pass a regular file path (directory, FIFO, device, and socket sources are rejected)`,
        "caller",
      );
    if (st.size > maxBytes)
      throw createCapcliError("E_EGRESS_OVERFLOW", `file ${rawRelPath} exceeds ${maxBytes} bytes`, "engine", st.size, maxBytes);
    const buf = new Uint8Array(st.size);
    let read = 0;
    while (read < st.size) {
      const n = readSync(fd, buf, read, st.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return read === st.size ? buf : buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

export function fileExistsValue(filePath: string): boolean {
  try {
    const fd = openSync(filePath, O_NOFOLLOW_RDONLY);
    closeSync(fd);
    return true;
  } catch (err) {
    return !isEnoent(err instanceof Error ? err : null);
  }
}

export function readOptionalTextFileValue(filePath: string): string | null {
  try {
    const base = filePath.split(/[\\/]/).pop() ?? filePath;
    return utf8.decode(readConfinedBytes(dirname(filePath), base, 64 * 1024 * 1024));
  } catch (err) {
    if (isEnoent(err instanceof Error ? err : null)) return null;
    throw err;
  }
}

export function readPayloadFileSafe(rawPath: string, worktreeDir: string): string {
  try {
    return utf8.decode(readConfinedBytes(worktreeDir, assertSafeRelativePath(rawPath), FROZEN_LIMITS.MAX_RPC_BYTES));
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, rawPath);
  }
}

export function readFileBytesValue(filePath: string): Uint8Array {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) throw createCapcliError("E_CONTRACT_VIOLATION", `symlink forbidden: ${filePath}`, "caller");
    if (!stat.isFile())
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        `not a regular file: ${filePath}; pass a regular file path (directory, FIFO, device, and socket sources are rejected)`,
        "caller",
      );
    const base = filePath.split(/[\\/]/).pop() ?? filePath;
    return readConfinedBytes(dirname(filePath), base, FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES);
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, filePath);
  }
}

export function relativizeWorkspacePath(workspaceDir: string, target: string): string {
  if (!isAbsolute(target)) return target;
  const rel = relative(resolve(workspaceDir), resolve(target));
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel) ? rel : target;
}

export function readWorktreeBlobSafeValue(rawPath: string, worktreeDir: string): Uint8Array {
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

export function resolveCanonicalPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch (err) {
    if (isEnoent(err instanceof Error ? err : null)) return resolve(filePath);
    throw wrapFsErr(err instanceof Error ? err : null, filePath);
  }
}

export const pathExistsValue = (path: string): boolean => existsSync(path);
