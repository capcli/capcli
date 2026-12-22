import { constants, type Stats, closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { ARCHIVE_LIMITS, type SourceArchiveEntry, assertSafeRelativePath, createCapcliError, extractErrCode } from "@capcli/protocol";

const O_NOFOLLOW_RDONLY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const isEnoent = (err: Error | null): boolean => err !== null && extractErrCode(err) === "ENOENT";

function readEntryBytes(absPath: string, relPath: string, maxBytes: number): Uint8Array {
  const fd = openSync(absPath, O_NOFOLLOW_RDONLY);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw createCapcliError("E_CONTRACT_VIOLATION", `not a regular file: ${relPath}; pass a regular file path`, "caller");
    if (st.size > maxBytes)
      throw createCapcliError("E_EGRESS_OVERFLOW", `file ${relPath} exceeds ${maxBytes} bytes`, "engine", st.size, maxBytes);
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

export function walkWorktreeEntries(worktreeDir: string): readonly SourceArchiveEntry[] {
  const skip = ARCHIVE_LIMITS.SKIP_DIRS;
  const maxFiles = ARCHIVE_LIMITS.MAX_FILES;
  const maxBytes = ARCHIVE_LIMITS.MAX_BYTES;
  const root = resolve(worktreeDir);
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
      const bytes = readEntryBytes(abs, relPath, maxBytes);
      totalBytes += bytes.byteLength;
      if (totalBytes > maxBytes) throw createCapcliError("E_EGRESS_OVERFLOW", `archive walk exceeded ${maxBytes} bytes`, "engine");
      out.push({ path: assertSafeRelativePath(relPath), bytes });
    }
  };
  walk(root, "");
  return out;
}
