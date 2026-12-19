import { createCapcliError } from "./errors.core.js";
import { ARCHIVE_LIMITS } from "./limits.core.js";
import type { SourceArchive, SourceArchiveEntry } from "./protocol.types.js";
import { assertEntityId, assertSafeRelativePath, cmpLex } from "./validators.core.js";

export function normalizeArchiveEntriesCore(entries: readonly SourceArchiveEntry[], sliceCell?: string): SourceArchive {
  const slice = sliceCell !== undefined && sliceCell.length > 0 ? assertEntityId(sliceCell, "slice cell") : undefined;
  if (entries.length > ARCHIVE_LIMITS.MAX_FILES) {
    throw createCapcliError(
      "E_EGRESS_OVERFLOW",
      `archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} files`,
      "caller",
      entries.length,
      ARCHIVE_LIMITS.MAX_FILES,
    );
  }
  const seen = new Set<string>();
  let totalBytes = 0;
  const out: SourceArchiveEntry[] = entries.map((entry) => {
    const path = assertSafeRelativePath(entry.path);
    if (path.split("/").some((seg) => ARCHIVE_LIMITS.SKIP_DIRS.has(seg))) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `forbidden archive path ${path}`, "caller");
    }
    if (seen.has(path)) throw createCapcliError("E_CONTRACT_VIOLATION", `duplicate archive path ${path}`, "caller");
    seen.add(path);
    totalBytes += entry.bytes.byteLength;
    if (totalBytes > ARCHIVE_LIMITS.MAX_BYTES) {
      throw createCapcliError(
        "E_EGRESS_OVERFLOW",
        `archive exceeds ${ARCHIVE_LIMITS.MAX_BYTES} bytes`,
        "caller",
        totalBytes,
        ARCHIVE_LIMITS.MAX_BYTES,
      );
    }
    return { path, bytes: entry.bytes.slice() };
  });
  out.sort((a, b) => cmpLex(a.path, b.path));
  return { entries: out, ...(slice !== undefined ? { sliceCell: slice } : {}) };
}
