import { createCapcliErrorCore } from "./errors.core.js";
import { ARCHIVE_LIMITS } from "./limits.types.js";
import { assertEntityIdCore, assertSafeRelativePathCore, cmpLexCore } from "./primitives.core.js";
import type { SourceArchive, SourceArchiveEntry } from "./protocol.types.js";

export const BUNDLE_FILE_RE: RegExp =
  /^(?:registry\.json|contracts\.d\.ts|bundle\.sig\.json|vault_refs\.json|cells\/[A-Za-z0-9_-]+\.js|views\/[A-Za-z0-9_-]+\.sql)$/;

const assertArchiveEntryPath = (entry: SourceArchiveEntry, seen: ReadonlySet<string>): string => {
  const path = assertSafeRelativePathCore(entry.path);
  if (path.split("/").some((seg) => ARCHIVE_LIMITS.SKIP_DIRS.has(seg))) {
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `forbidden archive path ${path}`, "caller");
  }
  if (seen.has(path)) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `duplicate archive path ${path}`, "caller");
  return path;
};

export function normalizeArchiveEntries(entries: readonly SourceArchiveEntry[], sliceCell?: string): SourceArchive {
  const slice = sliceCell !== undefined && sliceCell.length > 0 ? assertEntityIdCore(sliceCell, "slice cell") : undefined;
  if (entries.length > ARCHIVE_LIMITS.MAX_FILES) {
    throw createCapcliErrorCore(
      "E_EGRESS_OVERFLOW",
      `archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} files`,
      "caller",
      entries.length,
      ARCHIVE_LIMITS.MAX_FILES,
    );
  }
  const seen = new Set<string>();
  const out: SourceArchiveEntry[] = [];
  let totalBytes = 0;
  for (const entry of entries) {
    const path = assertArchiveEntryPath(entry, seen);
    if (path === ".capcli-root" || path === "instance.json") continue;
    seen.add(path);
    totalBytes += entry.bytes.byteLength;
    if (totalBytes > ARCHIVE_LIMITS.MAX_BYTES) {
      throw createCapcliErrorCore(
        "E_EGRESS_OVERFLOW",
        `archive exceeds ${ARCHIVE_LIMITS.MAX_BYTES} bytes`,
        "caller",
        totalBytes,
        ARCHIVE_LIMITS.MAX_BYTES,
      );
    }
    out.push({ path, bytes: entry.bytes.slice() });
  }
  out.sort((a, b) => cmpLexCore(a.path, b.path));
  return { entries: out, ...(slice !== undefined ? { sliceCell: slice } : {}) };
}
