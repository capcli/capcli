import { ARCHIVE_LIMITS, DiagCode, type SourceArchiveEntry, assertSafeRelativePath, createCapcliError, decodeUtf8 } from "@capcli/protocol";
import { readConfinedBytes, walkDir } from "./fs.adapter.js";
import { resolve } from "./path.adapter.js";

export function readConfinedText(rootDir: string, rawRelPath: string, maxBytes: number): string {
  return decodeUtf8(readConfinedBytes(rootDir, rawRelPath, maxBytes));
}

export function walkWorktreeEntries(
  rootDir: string,
  opts?: { readonly skipDirs?: ReadonlySet<string>; readonly maxFiles?: number; readonly maxBytes?: number },
): readonly SourceArchiveEntry[] {
  const skip = opts?.skipDirs ?? new Set(ARCHIVE_LIMITS.SKIP_DIRS);
  const maxFiles = opts?.maxFiles ?? ARCHIVE_LIMITS.MAX_FILES;
  const maxBytes = opts?.maxBytes ?? ARCHIVE_LIMITS.MAX_BYTES;
  const root = resolve(rootDir);
  const out: SourceArchiveEntry[] = [];
  let totalBytes = 0;
  walkDir(
    root,
    (entry) => {
      if (out.length >= maxFiles) return false;
      if (entry.kind !== "file") return undefined;
      const bytes = readConfinedBytes(root, entry.relPath, maxBytes);
      totalBytes += bytes.byteLength;
      if (totalBytes > maxBytes)
        throw createCapcliError({ code: DiagCode.E_EGRESS_OVERFLOW, remedy: `archive walk exceeded ${maxBytes} bytes`, culprit: "engine" });
      out.push({ path: assertSafeRelativePath(entry.relPath), bytes });
      return undefined;
    },
    { skipDirs: skip },
  );
  return out;
}
