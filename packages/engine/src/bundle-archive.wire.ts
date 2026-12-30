import {
  ARCHIVE_LIMITS,
  DiagCode,
  assertSafeRelativePath,
  concatBytes,
  createCapcliError,
  decodeUtf8,
  isPortableRelativePathCore,
  pathFoldKeyCore,
  readU32BeCore,
  rethrowDomainOrError,
  sortRecordEntries,
  utf8Bytes,
  writeU32BeCore,
} from "@capcli/protocol";
import { joinPath, resolvePath, zstdCompressBytes, zstdDecompressBytesCapped } from "@capcli/runtime";

const BUNDLE_MAGIC = utf8Bytes("CAPBNDL");
const BUNDLE_VERSION = 2;
const MAX_ENTRY_NAME_BYTES = 1_024;
const MAX_ENTRY_BYTES = 33_554_432;
const MAX_TOTAL_BYTES = 67_108_864;
const MAX_DECOMPRESSED_BYTES = MAX_TOTAL_BYTES + ARCHIVE_LIMITS.MAX_FILES * (MAX_ENTRY_NAME_BYTES + 8) + 64;
const MAX_COMPRESSED_BYTES = MAX_DECOMPRESSED_BYTES + 1_048_576;

type BundleArchiveFormat = "v2";

interface UnpackedBundleFile {
  readonly entryPath: string;
  readonly filePath: string;
  readonly bytes: Uint8Array;
}

interface UnpackedBundle {
  readonly root: string;
  readonly files: readonly UnpackedBundleFile[];
  readonly format: BundleArchiveFormat;
}

const assertArchiveFileCount = (count: number): void => {
  if (count > ARCHIVE_LIMITS.MAX_FILES)
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `bundle archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} entries`,
      culprit: "engine",
      measured: count,
      ceiling: ARCHIVE_LIMITS.MAX_FILES,
    });
};

const assertEntryCaps = (nameBytes: number, bodyBytes: number, totalBytes: number): void => {
  if (nameBytes === 0 || nameBytes > MAX_ENTRY_NAME_BYTES) {
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "bundle archive entry name size out of bounds", culprit: "engine" });
  }
  if (bodyBytes > MAX_ENTRY_BYTES)
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `bundle archive entry exceeds ${MAX_ENTRY_BYTES} bytes`,
      culprit: "engine",
      measured: bodyBytes,
      ceiling: MAX_ENTRY_BYTES,
    });
  if (totalBytes > MAX_TOTAL_BYTES)
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `bundle archive exceeds ${MAX_TOTAL_BYTES} bytes`,
      culprit: "engine",
      measured: totalBytes,
      ceiling: MAX_TOTAL_BYTES,
    });
};

export function compressBundleCells(files: Readonly<Record<string, Uint8Array>>): Uint8Array {
  const names = sortRecordEntries(files).map(([name]) => name);
  assertArchiveFileCount(names.length);

  const chunks: Uint8Array[] = [BUNDLE_MAGIC, new Uint8Array([BUNDLE_VERSION]), writeU32BeCore(names.length)];
  const folded = new Set<string>();
  let totalBytes = 0;
  for (const name of names) {
    const safeName = assertSafeRelativePath(name);
    if (!isPortableRelativePathCore(safeName) || folded.has(pathFoldKeyCore(safeName))) {
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `bundle archive entry path is not portable across filesystems: ${safeName}`,
        culprit: "caller",
      });
    }
    folded.add(pathFoldKeyCore(safeName));
    const nameBytes = utf8Bytes(safeName);
    const body = files[name] ?? new Uint8Array();
    totalBytes += body.byteLength;
    assertEntryCaps(nameBytes.byteLength, body.byteLength, totalBytes);
    chunks.push(writeU32BeCore(nameBytes.byteLength), nameBytes, writeU32BeCore(body.byteLength), body);
  }
  return zstdCompressBytes(concatBytes(chunks));
}

interface ZstdFrameHeader {
  readonly singleSegment: boolean;
  readonly dictIdBytes: number;
  readonly fcsBytes: number;
  readonly fcsOffset: number;
  readonly headerBytes: number;
}

const zstdFrameHeader = (descriptor: number): ZstdFrameHeader => {
  const singleSegment = (descriptor & 0x20) !== 0;
  const dictIdBytes = [0, 1, 2, 4][descriptor & 0x03] ?? 0;
  const fcsBytes = [singleSegment ? 1 : 0, 2, 4, 8][descriptor >> 6] ?? 0;
  const fcsOffset = 5 + (singleSegment ? 0 : 1) + dictIdBytes;
  return { singleSegment, dictIdBytes, fcsBytes, fcsOffset, headerBytes: fcsOffset + fcsBytes };
};
const zstdBlocksEnd = (bytes: Uint8Array, startOff: number): number => {
  let off = startOff;
  for (;;) {
    if (off + 3 > bytes.byteLength)
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "trailing garbage after zstd frame", culprit: "engine" });
    const header = (bytes[off] ?? 0) | ((bytes[off + 1] ?? 0) << 8) | ((bytes[off + 2] ?? 0) << 16);
    off += 3;
    const blockType = (header >> 1) & 0x03;
    if (blockType === 3)
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "trailing garbage after zstd frame", culprit: "engine" });
    off += blockType === 1 ? 1 : header >> 3;
    if (off > bytes.byteLength)
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "trailing garbage after zstd frame", culprit: "engine" });
    if ((header & 1) === 1) return off;
  }
};
const assertSingleZstdFrame = (bytes: Uint8Array): void => {
  if (bytes.byteLength < 6 || bytes[0] !== 0x28 || bytes[1] !== 0xb5 || bytes[2] !== 0x2f || bytes[3] !== 0xfd)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "trailing garbage after zstd frame", culprit: "engine" });
  const descriptor = bytes[4] ?? 0;
  let off = zstdBlocksEnd(bytes, zstdFrameHeader(descriptor).headerBytes);
  if ((descriptor & 0x04) !== 0) off += 4;
  if (off !== bytes.byteLength)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "trailing garbage after zstd frame", culprit: "engine" });
};

const declaredZstdContentSize = (bytes: Uint8Array): number | null => {
  const { fcsBytes, fcsOffset: off } = zstdFrameHeader(bytes[4] ?? 0);
  if (fcsBytes === 0) return null;
  if (off + fcsBytes > bytes.byteLength) return null;
  let value = 0n;
  for (let i = fcsBytes - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(bytes[off + i] ?? 0);
  if (fcsBytes === 2) value += 256n;
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
};

const readEntryU32 = (raw: Uint8Array, off: number): number => {
  if (off + 4 > raw.byteLength)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "truncated bundle archive", culprit: "engine" });
  return readU32BeCore(raw, off);
};

const parseEntries = (raw: Uint8Array, startOff: number, expectedCount: number, root: string): readonly UnpackedBundleFile[] => {
  const files: UnpackedBundleFile[] = [];
  const seen = new Set<string>();
  let off = startOff;
  let totalBytes = 0;
  let previousName = "";
  while (off < raw.byteLength) {
    assertArchiveFileCount(files.length + 1);
    const nameLen = readEntryU32(raw, off);
    off += 4;
    if (off + nameLen > raw.byteLength)
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt archive entry name", culprit: "engine" });
    const safeName = assertSafeRelativePath(decodeUtf8(raw.subarray(off, off + nameLen)));
    if (!isPortableRelativePathCore(safeName)) {
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `bundle archive entry path is not portable across filesystems: ${safeName}`,
        culprit: "engine",
      });
    }
    off += nameLen;
    const bodyLen = readEntryU32(raw, off);
    off += 4;
    if (off + bodyLen > raw.byteLength)
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt archive entry body", culprit: "engine" });
    totalBytes += bodyLen;
    assertEntryCaps(nameLen, bodyLen, totalBytes);
    if (seen.has(pathFoldKeyCore(safeName)))
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `duplicate bundle archive entry ${safeName}`, culprit: "engine" });
    if (previousName.length > 0 && safeName <= previousName) {
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "bundle archive entries are not sorted", culprit: "engine" });
    }
    seen.add(pathFoldKeyCore(safeName));
    previousName = safeName;
    files.push({ entryPath: safeName, filePath: joinPath(root, ...safeName.split("/")), bytes: raw.slice(off, off + bodyLen) });
    off += bodyLen;
  }
  if (files.length !== expectedCount) {
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: "bundle archive entry count mismatch or trailing garbage",
      culprit: "engine",
    });
  }
  return files;
};

export function unpackBundleZst(artifactsZst: Uint8Array, destDir: string): UnpackedBundle {
  if (artifactsZst.byteLength > MAX_COMPRESSED_BYTES)
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `compressed bundle archive exceeds ${MAX_COMPRESSED_BYTES} bytes`,
      culprit: "engine",
      measured: artifactsZst.byteLength,
      ceiling: MAX_COMPRESSED_BYTES,
    });
  assertSingleZstdFrame(artifactsZst);
  const declared = declaredZstdContentSize(artifactsZst);
  if (declared !== null && declared > MAX_DECOMPRESSED_BYTES)
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `decompressed bundle archive exceeds ${MAX_DECOMPRESSED_BYTES} bytes`,
      culprit: "engine",
      measured: declared,
      ceiling: MAX_DECOMPRESSED_BYTES,
    });
  let raw: Uint8Array;
  try {
    raw = zstdDecompressBytesCapped(artifactsZst, MAX_DECOMPRESSED_BYTES);
  } catch (err) {
    rethrowDomainOrError(
      err,
      createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt bundle archive compression", culprit: "engine" }),
    );
  }
  const root = resolvePath(destDir);
  const isV2 = raw.byteLength >= BUNDLE_MAGIC.byteLength + 1 && BUNDLE_MAGIC.every((byte, i) => raw[i] === byte);
  if (!isV2)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: "unsupported bundle archive format; expected CAPBNDL v2",
      culprit: "engine",
    });
  if (raw[BUNDLE_MAGIC.byteLength] !== BUNDLE_VERSION) {
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `unsupported bundle archive version ${raw[BUNDLE_MAGIC.byteLength] ?? -1}`,
      culprit: "engine",
    });
  }
  if (BUNDLE_MAGIC.byteLength + 5 > raw.byteLength)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "truncated bundle archive", culprit: "engine" });
  const count = readU32BeCore(raw, BUNDLE_MAGIC.byteLength + 1);
  assertArchiveFileCount(count);
  const files = parseEntries(raw, BUNDLE_MAGIC.byteLength + 5, count, root);
  return { root, files, format: "v2" };
}
