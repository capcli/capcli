import {
  ARCHIVE_LIMITS,
  DiagCode,
  FROZEN_LIMITS,
  type JcsValue,
  type SourceArchiveEntry,
  assertArchiveFileCount,
  assertPortableArchiveEntries,
  assertSafeRelativePath,
  createCapcliError,
  decodeUtf8,
  fromEntries,
  guardCallCore,
  isArrayOf,
  isJcsObject,
  mapBlobRefs,
  normalizeArchiveEntries,
  objectEntries,
  parseJcs,
} from "@capcli/protocol";
import { lstat, readConfinedBytes, walkDir, wrapFsErr } from "./fs.adapter.js";
import { joinPath, relativizePath, resolvePath } from "./path.adapter.js";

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

const wrapBlobRead = <T>(rawPath: string, fn: () => T): T => guardCallCore(fn, (err) => wrapFsErr(err, rawPath));

export function readPayloadText(rawPath: string, rootDir: string): string {
  return wrapBlobRead(rawPath, () => decodeUtf8(readConfinedBytes(rootDir, rawPath, FROZEN_LIMITS.MAX_RPC_BYTES)));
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
