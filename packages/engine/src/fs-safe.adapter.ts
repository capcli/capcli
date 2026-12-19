import {
  closeSync,
  constants as fsConstants,
  type Stats,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  statfsSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { type SourceArchiveEntry, assertSafeRelativePath, createCapcliError } from "@capcli/protocol";
import { newUuidAdapter } from "./runtime.adapter";

const O_NOFOLLOW_RDONLY = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
const O_ATOMIC_CREATE = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
const O_DIR_RDONLY = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY;

const errCodeOf = (err: object | null | undefined): string | null => {
  if (err === null || err === undefined) return null;
  const value = Object.getOwnPropertyDescriptor(err, "code")?.value;
  return typeof value === "string" ? value : null;
};
const isEnoent = (err: object | null | undefined): boolean => errCodeOf(err) === "ENOENT";

const ensureDirSync = (dir: string, mode: number): void => {
  mkdirSync(dir, { recursive: true, mode });
};

const fsyncDirSync = (dir: string): void => {
  const fd = openSync(dir, O_DIR_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const assertRegularOrMissing = (filePath: string): void => {
  try {
    const fd = openSync(filePath, O_NOFOLLOW_RDONLY);
    try {
      if (!fstatSync(fd).isFile()) {
        throw createCapcliError("E_CONTRACT_VIOLATION", `refusing to overwrite non-regular file ${filePath}`, "engine");
      }
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (!isEnoent(err instanceof Error ? err : null)) throw err;
  }
};

export function writeFileAtomicAdapter(filePath: string, bytes: Uint8Array, opts?: { readonly mode?: number; readonly dirMode?: number }): void {
  const mode = opts?.mode ?? 0o600;
  const dirMode = opts?.dirMode ?? 0o700;
  const target = resolve(filePath);
  ensureDirSync(dirname(target), dirMode);
  assertRegularOrMissing(target);
  const tmp = `${target}.${newUuidAdapter()}.tmp`;
  const fd = openSync(tmp, O_ATOMIC_CREATE, mode);
  try {
    let written = 0;
    while (written < bytes.byteLength) {
      written += writeSync(fd, bytes, written, bytes.byteLength - written);
    }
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
    } catch {
      // temp cleanup is best-effort; the original failure propagates
    }
    throw err;
  }
}

const assertConfinedPath = (rootDir: string, rawRelPath: string): string => {
  const clean = assertSafeRelativePath(rawRelPath);
  const root = resolve(rootDir);
  const target = resolve(root, clean);
  const rel = relative(root, target);
  if (rel === "" || rel.startsWith("..") || /^\/|^[a-zA-Z]:/.test(rel)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `path escapes confinement ${rawRelPath}`, "engine");
  }
  return target;
};

export function writeConfinedFileAdapter(
  rootDir: string,
  rawRelPath: string,
  bytes: Uint8Array,
  opts?: { readonly mode?: number },
): void {
  writeFileAtomicAdapter(assertConfinedPath(rootDir, rawRelPath), bytes, { mode: opts?.mode ?? 0o600 });
}

export function readConfinedBytesAdapter(rootDir: string, rawRelPath: string, maxBytes: number): Uint8Array {
  const target = assertConfinedPath(rootDir, rawRelPath);
  const fd = openSync(target, O_NOFOLLOW_RDONLY);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw createCapcliError("E_CONTRACT_VIOLATION", `not a regular file ${rawRelPath}`, "engine");
    if (st.size > maxBytes) {
      throw createCapcliError("E_EGRESS_OVERFLOW", `file ${rawRelPath} exceeds ${maxBytes} bytes`, "engine", st.size, maxBytes);
    }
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

const baseNameOf = (filePath: string): string => filePath.split(/[\\/]/).pop() ?? filePath;

export function readFileBytesAdapter(filePath: string, maxBytes: number = 64 * 1024 * 1024): Uint8Array {
  return readConfinedBytesAdapter(dirname(filePath), baseNameOf(filePath), maxBytes);
}

const readOptionalBytes = (filePath: string, maxBytes: number): Uint8Array | null => {
  try {
    return readConfinedBytesAdapter(dirname(filePath), baseNameOf(filePath), maxBytes);
  } catch (err) {
    if (isEnoent(err instanceof Error ? err : null)) return null;
    throw err;
  }
};

export function readOptionalFileTextAdapter(filePath: string): string | null {
  const bytes = readOptionalBytes(filePath, 64 * 1024 * 1024);
  return bytes === null ? null : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function fileExistsAdapter(filePath: string): boolean {
  try {
    const fd = openSync(filePath, O_NOFOLLOW_RDONLY);
    closeSync(fd);
    return true;
  } catch (err) {
    return !isEnoent(err instanceof Error ? err : null);
  }
}

export function readFreeDiskPctAdapter(path: string): number {
  let probe = resolve(path);
  for (;;) {
    if (fileExistsAdapter(probe)) break;
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const st = statfsSync(probe);
  return st.blocks === 0 ? 0 : (Number(st.bavail) / Number(st.blocks)) * 100;
}

const DEFAULT_SKIP_DIRS: ReadonlySet<string> = new Set([".capcli", ".git", "node_modules"]);

export function walkSafeDirAdapter(
  rootDir: string,
  opts?: { readonly skipDirs?: ReadonlySet<string>; readonly maxFiles?: number; readonly maxBytes?: number },
): readonly SourceArchiveEntry[] {
  const skip = opts?.skipDirs ?? DEFAULT_SKIP_DIRS;
  const maxFiles = opts?.maxFiles ?? 1_024;
  const maxBytes = opts?.maxBytes ?? 8_388_608;
  const root = resolve(rootDir);
  const out: SourceArchiveEntry[] = [];
  let totalBytes = 0;
  const lstatSafe = (p: string): Stats | null => {
    try {
      return lstatSync(p);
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
      const bytes = readConfinedBytesAdapter(root, relPath, maxBytes);
      totalBytes += bytes.byteLength;
      if (totalBytes > maxBytes) {
        throw createCapcliError("E_EGRESS_OVERFLOW", `archive walk exceeded ${maxBytes} bytes`, "engine");
      }
      out.push({ path: assertSafeRelativePath(relPath), bytes });
    }
  };
  walk(root, "");
  return out;
}
