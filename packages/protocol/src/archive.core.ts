import { createCapcliError } from "./diagnostics.core.js";
import { assertEntityId } from "./ids.core.js";
import { ARCHIVE_LIMITS } from "./limits.core.js";
import { cmpLex, fromEntries, isArrayOf, isJcsObject, objectEntries } from "./object.core.js";
import { assertSafeRelativePath } from "./path.core.js";
import type { SourceArchive, SourceArchiveEntry } from "./protocol.types.js";
import type { JcsValue } from "./wire.types.js";

export const BUNDLE_FILE_RE: RegExp =
  /^(?:registry\.json|contracts\.d\.ts|bundle\.sig\.json|vault_refs\.json|cells\/[A-Za-z0-9_-]+\.js|views\/[A-Za-z0-9_-]+\.sql)$/;

const assertArchiveEntryPath = (entry: SourceArchiveEntry, seen: ReadonlySet<string>): string => {
  const path = assertSafeRelativePath(entry.path);
  if (path.split("/").some((seg) => ARCHIVE_LIMITS.SKIP_DIRS.includes(seg))) {
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `forbidden archive path ${path}`, culprit: "caller" });
  }
  if (seen.has(path))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `duplicate archive path ${path}`, culprit: "caller" });
  return path;
};

export function normalizeArchiveEntries(entries: readonly SourceArchiveEntry[], sliceCell?: string): SourceArchive {
  const slice = sliceCell !== undefined && sliceCell.length > 0 ? assertEntityId(sliceCell, "slice cell") : undefined;
  if (entries.length > ARCHIVE_LIMITS.MAX_FILES) {
    throw createCapcliError({
      code: "E_EGRESS_OVERFLOW",
      remedy: `archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} files`,
      culprit: "caller",
      measured: entries.length,
      ceiling: ARCHIVE_LIMITS.MAX_FILES,
    });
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
      throw createCapcliError({
        code: "E_EGRESS_OVERFLOW",
        remedy: `archive exceeds ${ARCHIVE_LIMITS.MAX_BYTES} bytes`,
        culprit: "caller",
        measured: totalBytes,
        ceiling: ARCHIVE_LIMITS.MAX_BYTES,
      });
    }
    out.push({ path, bytes: entry.bytes.slice() });
  }
  out.sort((a, b) => cmpLex(a.path, b.path));
  return { entries: out, ...(slice !== undefined ? { slice } : {}) };
}

export function mapBlobRefs(value: JcsValue, resolve: (blobPath: string) => JcsValue): JcsValue {
  if (typeof value === "string" && value.startsWith("@blob:")) return resolve(value.slice(6));
  if (isArrayOf(value)) return value.map((item) => mapBlobRefs(item, resolve));
  if (isJcsObject(value)) return fromEntries(objectEntries(value).map(([k, v]) => [k, mapBlobRefs(v, resolve)]));
  return value;
}

export function assertResolvedPayload(value: JcsValue): JcsValue {
  if (typeof value === "string" && value.startsWith("@blob:"))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "unresolved @blob: reference in remote payload", culprit: "caller" });
  if (isArrayOf(value)) return value.map((item) => assertResolvedPayload(item));
  if (isJcsObject(value)) return fromEntries(objectEntries(value).map(([k, v]) => [k, assertResolvedPayload(v)]));
  return value;
}
