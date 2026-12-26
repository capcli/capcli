import { ARCHIVE_LIMITS, DiagCode, assertSafeRelativePath, concatBytes, createCapcliError, decodeUtf8, utf8Bytes } from "@capcli/protocol";
import { join, resolve, zstdCompressBytes, zstdDecompressBytes } from "@capcli/runtime";
import { isPortableRelativePathCore, pathFoldKeyCore } from "./portable-path.core.js";

const BUNDLE_MAGIC = utf8Bytes("CAPBNDL");
const BUNDLE_VERSION = 2;
const MAX_ENTRY_NAME_BYTES = 1_024;
const MAX_ENTRY_BYTES = 33_554_432;
const MAX_TOTAL_BYTES = 67_108_864;
const MAX_DECOMPRESSED_BYTES = MAX_TOTAL_BYTES + ARCHIVE_LIMITS.MAX_FILES * (MAX_ENTRY_NAME_BYTES + 8) + 64;
const MAX_COMPRESSED_BYTES = MAX_DECOMPRESSED_BYTES + 1_048_576;

export type BundleArchiveFormat = "v2";

export interface UnpackedBundleFile {
  readonly filePath: string;
  readonly bytes: Uint8Array;
}

export interface UnpackedBundle {
  readonly root: string;
  readonly files: readonly UnpackedBundleFile[];
  readonly format: BundleArchiveFormat;
}

const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
};

const readU32 = (buf: Uint8Array, off: number): number => {
  if (off + 4 > buf.byteLength)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "truncated bundle archive", culprit: "engine" });
  return new DataView(buf.buffer, buf.byteOffset + off, 4).getUint32(0, false);
};

const assertEntryCaps = (nameBytes: number, bodyBytes: number, totalBytes: number): void => {
  if (nameBytes === 0 || nameBytes > MAX_ENTRY_NAME_BYTES) {
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "bundle archive entry name size out of bounds", culprit: "engine" });
  }
  if (bodyBytes > MAX_ENTRY_BYTES) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `bundle archive entry exceeds ${MAX_ENTRY_BYTES} bytes`,
      culprit: "engine",
      measured: bodyBytes,
      ceiling: MAX_ENTRY_BYTES,
    });
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `bundle archive exceeds ${MAX_TOTAL_BYTES} bytes`,
      culprit: "engine",
      measured: totalBytes,
      ceiling: MAX_TOTAL_BYTES,
    });
  }
};

export function compressBundleCells(files: Readonly<Record<string, Uint8Array>>): Uint8Array {
  const names = Object.keys(files).sort();
  if (names.length > ARCHIVE_LIMITS.MAX_FILES) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `bundle archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} entries`,
      culprit: "engine",
      measured: names.length,
      ceiling: ARCHIVE_LIMITS.MAX_FILES,
    });
  }

  const chunks: Uint8Array[] = [BUNDLE_MAGIC, new Uint8Array([BUNDLE_VERSION]), u32(names.length)];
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
    chunks.push(u32(nameBytes.byteLength), nameBytes, u32(body.byteLength), body);
  }
  return zstdCompressBytes(concatBytes(chunks));
}

const zstdFrameFail = (): never => {
  throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "trailing garbage after zstd frame", culprit: "engine" });
};
const zstdHeaderBytes = (descriptor: number): number => {
  const fcsFlag = descriptor >> 6;
  const singleSegment = (descriptor & 0x20) !== 0;
  const dictIdBytes = [0, 1, 2, 4][descriptor & 0x03] ?? 0;
  const fcsBytes = [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag] ?? 0;
  return 5 + (singleSegment ? 0 : 1) + dictIdBytes + fcsBytes;
};
const zstdBlocksEnd = (bytes: Uint8Array, startOff: number): number => {
  let off = startOff;
  for (;;) {
    if (off + 3 > bytes.byteLength) zstdFrameFail();
    const header = (bytes[off] ?? 0) | ((bytes[off + 1] ?? 0) << 8) | ((bytes[off + 2] ?? 0) << 16);
    off += 3;
    const blockType = (header >> 1) & 0x03;
    if (blockType === 3) zstdFrameFail();
    off += blockType === 1 ? 1 : header >> 3;
    if (off > bytes.byteLength) zstdFrameFail();
    if ((header & 1) === 1) return off;
  }
};
const assertSingleZstdFrame = (bytes: Uint8Array): void => {
  if (bytes.byteLength < 6 || bytes[0] !== 0x28 || bytes[1] !== 0xb5 || bytes[2] !== 0x2f || bytes[3] !== 0xfd) zstdFrameFail();
  const descriptor = bytes[4] ?? 0;
  let off = zstdBlocksEnd(bytes, zstdHeaderBytes(descriptor));
  if ((descriptor & 0x04) !== 0) off += 4;
  if (off !== bytes.byteLength) zstdFrameFail();
};

/**
 * Runtime zstd decompress has no max-output parameter, so the cap is enforced
 * before decompression whenever the frame declares its content size (FCS
 * field), plus compressed-size and post-decompress length checks. A frame
 * without FCS from a hostile source can still allocate past the cap before
 * the post-check rejects it; that residual needs a runtime capped API.
 */
const declaredZstdContentSize = (bytes: Uint8Array): number | null => {
  const descriptor = bytes[4] ?? 0;
  const fcsFlag = descriptor >> 6;
  const singleSegment = (descriptor & 0x20) !== 0;
  const dictIdBytes = [0, 1, 2, 4][descriptor & 0x03] ?? 0;
  const fcsBytes = [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag] ?? 0;
  if (fcsBytes === 0) return null;
  const off = 5 + (singleSegment ? 0 : 1) + dictIdBytes;
  if (off + fcsBytes > bytes.byteLength) return null;
  let value = 0n;
  for (let i = fcsBytes - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(bytes[off + i] ?? 0);
  if (fcsBytes === 2) value += 256n;
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
};

const decompressCapped = (artifactsZst: Uint8Array): Uint8Array => {
  if (artifactsZst.byteLength > MAX_COMPRESSED_BYTES) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `compressed bundle archive exceeds ${MAX_COMPRESSED_BYTES} bytes`,
      culprit: "engine",
      measured: artifactsZst.byteLength,
      ceiling: MAX_COMPRESSED_BYTES,
    });
  }
  assertSingleZstdFrame(artifactsZst);
  const declared = declaredZstdContentSize(artifactsZst);
  if (declared !== null && declared > MAX_DECOMPRESSED_BYTES) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `decompressed bundle archive exceeds ${MAX_DECOMPRESSED_BYTES} bytes`,
      culprit: "engine",
      measured: declared,
      ceiling: MAX_DECOMPRESSED_BYTES,
    });
  }
  let raw: Uint8Array;
  try {
    raw = zstdDecompressBytes(artifactsZst);
  } catch {
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt bundle archive compression", culprit: "engine" });
  }
  if (raw.byteLength > MAX_DECOMPRESSED_BYTES) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `decompressed bundle archive exceeds ${MAX_DECOMPRESSED_BYTES} bytes`,
      culprit: "engine",
      measured: raw.byteLength,
      ceiling: MAX_DECOMPRESSED_BYTES,
    });
  }
  return raw;
};

const parseEntries = (raw: Uint8Array, startOff: number, expectedCount: number, root: string): readonly UnpackedBundleFile[] => {
  const files: UnpackedBundleFile[] = [];
  const seen = new Set<string>();
  let off = startOff;
  let totalBytes = 0;
  let previousName = "";
  while (off < raw.byteLength) {
    if (files.length >= ARCHIVE_LIMITS.MAX_FILES) {
      throw createCapcliError({
        code: DiagCode.E_EGRESS_OVERFLOW,
        remedy: `bundle archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} entries`,
        culprit: "engine",
      });
    }
    const nameLen = readU32(raw, off);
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
    const bodyLen = readU32(raw, off);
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
    files.push({ filePath: join(root, ...safeName.split("/")), bytes: raw.slice(off, off + bodyLen) });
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
  const raw = decompressCapped(artifactsZst);
  const root = resolve(destDir);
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
  const count = readU32(raw, BUNDLE_MAGIC.byteLength + 1);
  if (count > ARCHIVE_LIMITS.MAX_FILES) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `bundle archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} entries`,
      culprit: "engine",
      measured: count,
      ceiling: ARCHIVE_LIMITS.MAX_FILES,
    });
  }
  const files = parseEntries(raw, BUNDLE_MAGIC.byteLength + 5, count, root);
  return { root, files, format: "v2" };
}

export function decompressZstBytes(zstBytes: Uint8Array, maxOutputBytes = 2_147_483_647): Uint8Array {
  const declared = declaredZstdContentSize(zstBytes);
  if (declared !== null && declared > maxOutputBytes) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `decompressed bytes exceed ${maxOutputBytes}`,
      culprit: "engine",
      measured: declared,
      ceiling: maxOutputBytes,
    });
  }
  let raw: Uint8Array;
  try {
    raw = zstdDecompressBytes(zstBytes);
  } catch {
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt zstd bytes", culprit: "engine" });
  }
  if (raw.byteLength > maxOutputBytes) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `decompressed bytes exceed ${maxOutputBytes}`,
      culprit: "engine",
      measured: raw.byteLength,
      ceiling: maxOutputBytes,
    });
  }
  return raw;
}
