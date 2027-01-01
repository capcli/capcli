import {
  ARCHIVE_LIMITS,
  DiagCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  MODULE_SOURCE_DIRS,
  type SourceArchive,
  type SourceArchiveEntry,
  assertClosedKeys,
  createCapcliError,
  fromEntries,
  isArrayOf,
  isJcsObject,
  isModuleIdCore,
  isPortableRelativePathCore,
  mapBlobRefs,
  normalizeArchiveEntries,
  objectEntries,
  parseJcs,
  pathFoldKeyCore,
} from "@capcli/protocol";
import { readPayloadText, readWorktreeBlobBytes } from "./blob-source.wire.js";
import { decodeBase64, encodeBase64 } from "./crypto.adapter.js";
import { lstat, walkDir } from "./fs.adapter.js";
import { joinPath } from "./path.adapter.js";
import { walkWorktreeEntries } from "./worktree.wire.js";

function assertArchiveFileCount(fileCount: number): void {
  if (fileCount <= ARCHIVE_LIMITS.MAX_FILES) return;
  throw createCapcliError({
    code: DiagCode.E_EGRESS_OVERFLOW,
    remedy: `archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} files`,
    culprit: "caller",
    measured: fileCount,
    ceiling: ARCHIVE_LIMITS.MAX_FILES,
  });
}

function archivePathModule(path: string): string | undefined {
  const segments = path.split("/");
  if (!isPortableRelativePathCore(path))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `forbidden archive path ${path}`, culprit: "caller" });
  if (segments.some((segment) => segment.toLowerCase() === "private"))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `forbidden private archive path ${path}`, culprit: "caller" });
  if (segments[0] !== "modules") {
    if (segments[0]?.toLowerCase() === "modules")
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `malformed module archive path ${path}`,
        culprit: "caller",
      });
    return undefined;
  }
  const moduleId = segments[1];
  if (moduleId === undefined || segments.length < 3 || !isModuleIdCore(moduleId))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `malformed module archive path ${path}`, culprit: "caller" });
  return moduleId;
}

const isModuleSourcePath = (path: string): boolean => {
  const segments = path.split("/");
  const head = segments[2];
  if (head !== undefined && MODULE_SOURCE_DIRS.includes(head)) return segments.length > 3;
  return head === "contracts" && segments[3] === "views" && segments.length > 4;
};

function filterArchiveEntries(entries: readonly SourceArchiveEntry[], slice?: string): readonly SourceArchiveEntry[] {
  const folded = new Set<string>();
  for (const entry of entries) {
    const key = pathFoldKeyCore(entry.path);
    if (folded.has(key))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `duplicate archive path ${entry.path}`,
        culprit: "caller",
      });
    folded.add(key);
  }
  const classified = entries.map((entry) => ({ entry, module_id: archivePathModule(entry.path) }));
  const sliceModule = slice !== undefined && slice.length > 0 && classified.some((item) => item.module_id === slice) ? slice : undefined;
  return classified
    .filter((item) => {
      if (sliceModule !== undefined)
        return item.entry.path === "system.manifest" || (item.module_id === sliceModule && isModuleSourcePath(item.entry.path));
      return item.module_id === undefined || isModuleSourcePath(item.entry.path);
    })
    .map((item) => item.entry);
}

function assertWorktreeConfinement(worktreeDir: string): void {
  let fileCount = 0;
  walkDir(
    worktreeDir,
    (entry) => {
      if (ARCHIVE_LIMITS.SKIP_DIRS.includes(entry.name)) return undefined;
      if (entry.kind === "symlink")
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `symlink forbidden: ${entry.relPath}`,
          culprit: "caller",
        });
      if (entry.kind === "file") fileCount += 1;
      return undefined;
    },
    { skipDirs: new Set(ARCHIVE_LIMITS.SKIP_DIRS) },
  );
  assertArchiveFileCount(fileCount);
}

function assertNoCrossBoundaryHardlinks(worktreeDir: string, entries: readonly SourceArchiveEntry[]): void {
  const ownerByIno = new Map<number, string>();
  for (const entry of entries) {
    const ino = lstat(joinPath(worktreeDir, ...entry.path.split("/"))).ino;
    if (ino === 0) continue;
    const owner = archivePathModule(entry.path) ?? "";
    const seen = ownerByIno.get(ino);
    if (seen !== undefined && seen !== owner)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `hardlink crosses archive boundary: ${entry.path}`,
        culprit: "caller",
      });
    ownerByIno.set(ino, owner);
  }
}

export function collectWorktreeArchive(worktreeDir: string, slice?: string): SourceArchive {
  assertWorktreeConfinement(worktreeDir);
  const entries = walkWorktreeEntries(worktreeDir);
  assertNoCrossBoundaryHardlinks(worktreeDir, entries);
  return normalizeArchiveEntries(filterArchiveEntries(entries, slice), slice);
}

export async function resolveBlobRefsAsync(value: JcsValue, readAndUpload: (blobPath: string) => Promise<string>): Promise<JcsValue> {
  if (typeof value === "string" && value.startsWith("@blob:")) return `blob://${await readAndUpload(value.slice(6))}`;
  if (isArrayOf(value)) return Promise.all(value.map((item) => resolveBlobRefsAsync(item, readAndUpload)));
  if (isJcsObject(value)) {
    const entries = await Promise.all(
      objectEntries(value).map(async ([k, v]) => [k, await resolveBlobRefsAsync(v, readAndUpload)] as const),
    );
    return fromEntries(entries);
  }
  return value;
}

export function encodeTransportArchive(archive: SourceArchive): JcsObject {
  return {
    slice_cell: archive.slice ?? null,
    entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBase64(e.bytes) })),
  };
}

function assertArchiveShape(rawArchive: JcsValue): asserts rawArchive is JcsObject & { readonly entries: readonly JcsValue[] } {
  if (!isJcsObject(rawArchive) || !isArrayOf(rawArchive["entries"]))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "invalid transport archive", culprit: "caller" });
  assertClosedKeys(rawArchive, ["slice_cell", "entries"], "archive");
  const rawSlice = rawArchive["slice_cell"];
  if (rawSlice !== undefined && rawSlice !== null && typeof rawSlice !== "string")
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "invalid transport archive slice_cell", culprit: "caller" });
}

export function decodeTransportArchive(rawArchive: JcsValue | undefined): SourceArchive | undefined {
  if (rawArchive === undefined) return undefined;
  if (rawArchive === null)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "archive must not be null; omit it instead",
      culprit: "caller",
    });
  assertArchiveShape(rawArchive);
  const rawSlice = rawArchive["slice_cell"];
  if (rawArchive["entries"].length > ARCHIVE_LIMITS.MAX_FILES) {
    assertArchiveFileCount(rawArchive["entries"].length);
  }
  let totalB64 = 0;
  const entries = rawArchive["entries"].map((e) => {
    if (!isJcsObject(e) || typeof e["path"] !== "string" || e["path"].length === 0 || typeof e["b64"] !== "string") {
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "corrupt transport archive entry", culprit: "caller" });
    }
    assertClosedKeys(e, ["path", "b64"], "archive entry");
    totalB64 += e["b64"].length;
    if (totalB64 > FROZEN_LIMITS.MAX_RPC_BYTES)
      throw createCapcliError({
        code: DiagCode.E_EGRESS_OVERFLOW,
        remedy: "archive exceeds RPC ceiling",
        culprit: "caller",
        measured: totalB64,
        ceiling: FROZEN_LIMITS.MAX_RPC_BYTES,
      });
    return { path: e["path"], bytes: decodeBase64(e["b64"]) };
  });
  const slice = typeof rawSlice === "string" && rawSlice.length > 0 ? rawSlice : undefined;
  const normalized = normalizeArchiveEntries(filterArchiveEntries(entries, slice), slice);
  return { entries: normalized.entries, ...(slice !== undefined ? { slice } : {}) };
}

export function resolveClientPayloadInput(rawArg: string, worktreeDir: string, uploadBlob?: (bytes: Uint8Array) => string): JcsValue {
  const text = rawArg.startsWith("@") ? readPayloadText(rawArg.slice(1), worktreeDir) : rawArg;
  const parsed = parseJcs(text);
  return uploadBlob !== undefined ? mapBlobRefs(parsed, (p) => `blob://${uploadBlob(readWorktreeBlobBytes(p, worktreeDir))}`) : parsed;
}
