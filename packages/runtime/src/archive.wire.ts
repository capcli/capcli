import {
  ARCHIVE_LIMITS,
  DiagCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type SourceArchive,
  type SourceArchiveEntry,
  assertClosedKeys,
  assertSafeRelativePath,
  createCapcliError,
  decodeUtf8,
  fromEntries,
  guardCallCore,
  isArrayOf,
  isJcsObject,
  isPortableRelativePathCore,
  mapBlobRefs,
  normalizeArchiveEntries,
  objectEntries,
  parseJcs,
  pathFoldKeyCore,
  relativePathEscapes,
} from "@capcli/protocol";
import { decodeBase64, encodeBase64 } from "./crypto.adapter.js";
import { lstat, readConfinedBytes, resolveCanonicalPath, walkDir, wrapFsErr } from "./fs.adapter.js";
import { joinPath, relativePath, relativizePath, resolvePath } from "./path.adapter.js";

export interface ArchiveWalkOptions {
  readonly skipDirs?: ReadonlySet<string> | undefined;
  readonly maxFiles?: number | undefined;
  readonly maxBytes?: number | undefined;
}

export function walkArchiveEntries(rootDir: string, opts?: ArchiveWalkOptions): readonly SourceArchiveEntry[] {
  const skip = opts?.skipDirs ?? new Set(ARCHIVE_LIMITS.SKIP_DIRS);
  const maxFiles = opts?.maxFiles ?? ARCHIVE_LIMITS.MAX_FILES;
  const maxBytes = opts?.maxBytes ?? ARCHIVE_LIMITS.MAX_BYTES;
  const root = resolvePath(rootDir);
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

const assertArchiveFileCount = (fileCount: number): void => {
  if (fileCount <= ARCHIVE_LIMITS.MAX_FILES) return;
  throw createCapcliError({
    code: DiagCode.E_EGRESS_OVERFLOW,
    remedy: `archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} files`,
    culprit: "caller",
    measured: fileCount,
    ceiling: ARCHIVE_LIMITS.MAX_FILES,
  });
};

const assertPortableArchiveEntries = (entries: readonly SourceArchiveEntry[]): void => {
  const folded = new Set<string>();
  for (const entry of entries) {
    if (!isPortableRelativePathCore(entry.path))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `forbidden archive path ${entry.path}`, culprit: "caller" });
    const key = pathFoldKeyCore(entry.path);
    if (folded.has(key))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `duplicate archive path ${entry.path}`,
        culprit: "caller",
      });
    folded.add(key);
  }
};

export interface ArchiveCollectOptions {
  readonly include?: ((path: string) => boolean) | undefined;
  readonly hardlinkOwner?: ((path: string) => string) | undefined;
  readonly skipDirs?: ReadonlySet<string> | undefined;
}

export function collectArchiveEntries(rootDir: string, opts?: ArchiveCollectOptions): readonly SourceArchiveEntry[] {
  const skipDirs = opts?.skipDirs ?? new Set(ARCHIVE_LIMITS.SKIP_DIRS);
  let fileCount = 0;
  walkDir(
    rootDir,
    (entry) => {
      if (skipDirs.has(entry.name)) return undefined;
      if (entry.kind === "symlink")
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `symlink forbidden: ${entry.relPath}`,
          culprit: "caller",
        });
      if (entry.kind === "file") fileCount += 1;
      return undefined;
    },
    { skipDirs },
  );
  assertArchiveFileCount(fileCount);
  const entries = walkArchiveEntries(rootDir, { skipDirs });
  assertPortableArchiveEntries(entries);
  const ownerByIno = new Map<number, string>();
  for (const entry of entries) {
    const ino = lstat(joinPath(rootDir, ...entry.path.split("/"))).ino;
    if (ino === 0) continue;
    const owner = opts?.hardlinkOwner?.(entry.path) ?? entry.path;
    const seen = ownerByIno.get(ino);
    if (seen !== undefined && seen !== owner)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `hardlink crosses archive boundary: ${entry.path}`,
        culprit: "caller",
      });
    ownerByIno.set(ino, owner);
  }
  const included = opts?.include === undefined ? entries : entries.filter((entry) => opts.include?.(entry.path) === true);
  return normalizeArchiveEntries(included).entries;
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

export type ArchiveEntryFilter = (entries: readonly SourceArchiveEntry[], slice: string | undefined) => readonly SourceArchiveEntry[];

export function decodeTransportArchive(rawArchive: JcsValue | undefined, filter?: ArchiveEntryFilter): SourceArchive | undefined {
  if (rawArchive === undefined) return undefined;
  if (rawArchive === null)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "archive must not be null; omit it instead",
      culprit: "caller",
    });
  assertArchiveShape(rawArchive);
  const rawSlice = rawArchive["slice_cell"];
  assertArchiveFileCount(rawArchive["entries"].length);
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
  assertPortableArchiveEntries(entries);
  const slice = typeof rawSlice === "string" && rawSlice.length > 0 ? rawSlice : undefined;
  const filtered = filter === undefined ? entries : filter(entries, slice);
  const normalized = normalizeArchiveEntries(filtered, slice);
  return { entries: normalized.entries, ...(slice !== undefined ? { slice } : {}) };
}

const wrapBlobRead = <T>(rawPath: string, fn: () => T): T => guardCallCore(fn, (err) => wrapFsErr(err, rawPath));

export function readPayloadText(rawPath: string, rootDir: string): string {
  return wrapBlobRead(rawPath, () => decodeUtf8(readConfinedBytes(rootDir, assertSafeRelativePath(rawPath), FROZEN_LIMITS.MAX_RPC_BYTES)));
}

export interface ConfinedBlobOptions {
  readonly excludePrefixes?: readonly string[] | undefined;
}

export function readConfinedBlobBytes(rawPath: string, rootDir: string, opts?: ConfinedBlobOptions): Uint8Array {
  return wrapBlobRead(rawPath, () => {
    const clean = assertSafeRelativePath(rawPath);
    for (const prefix of opts?.excludePrefixes ?? []) {
      if (clean === prefix || clean.startsWith(`${prefix}/`))
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `blob source ${JSON.stringify(rawPath)} is under ${prefix} and is rejected`,
          culprit: "caller",
        });
    }
    const realBase = resolveCanonicalPath(rootDir);
    const realTarget = resolveCanonicalPath(joinPath(realBase, clean));
    if (relativePathEscapes(relativePath(realBase, realTarget), false))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `blob source ${JSON.stringify(rawPath)} escapes the workspace`,
        culprit: "caller",
      });
    return readConfinedBytes(rootDir, clean, FROZEN_LIMITS.MAX_RPC_BYTES);
  });
}

export function readBlobSource(rootDir: string, target: string, opts?: ConfinedBlobOptions): Uint8Array {
  const relPath = relativizePath(rootDir, target, { realpathBase: true });
  try {
    assertSafeRelativePath(relPath);
  } catch {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `blob source ${JSON.stringify(target)} must be a regular file inside the workspace; absolute paths outside the workspace and ../ paths are rejected`,
      culprit: "caller",
    });
  }
  return readConfinedBlobBytes(relPath, rootDir, opts);
}

export function resolveClientPayloadInput(
  rawArg: string,
  rootDir: string,
  uploadBlob?: (bytes: Uint8Array) => string,
  opts?: ConfinedBlobOptions,
): JcsValue {
  const text = rawArg.startsWith("@") ? readPayloadText(rawArg.slice(1), rootDir) : rawArg;
  const parsed = parseJcs(text);
  return uploadBlob !== undefined ? mapBlobRefs(parsed, (p) => `blob://${uploadBlob(readConfinedBlobBytes(p, rootDir, opts))}`) : parsed;
}
