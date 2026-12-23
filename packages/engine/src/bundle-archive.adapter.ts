import { resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { ARCHIVE_LIMITS, DiagCode, assertSafeRelativePath, concatBytes, createCapcliError, decodeUtf8, utf8Bytes } from "@capcli/protocol";
import { zstdCompressBytes } from "@capcli/runtime";

const BUNDLE_MAGIC = utf8Bytes("CAPBNDL");
const BUNDLE_VERSION = 2;
const MAX_ENTRY_NAME_BYTES = 1_024;
const MAX_ENTRY_BYTES = 33_554_432;
const MAX_TOTAL_BYTES = 67_108_864;
const MAX_DECOMPRESSED_BYTES = MAX_TOTAL_BYTES + ARCHIVE_LIMITS.MAX_FILES * (MAX_ENTRY_NAME_BYTES + 8) + 64;
const MAX_COMPRESSED_BYTES = MAX_DECOMPRESSED_BYTES + 1_048_576;

interface UnpackedBundle {
  readonly root: string;
  readonly files: readonly { readonly filePath: string; readonly bytes: Uint8Array }[];
  readonly format: "v2" | "legacy-v1";
  readonly legacy: boolean;
}

interface UnpackBundleOptions {
  readonly allowLegacy?: boolean | undefined;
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

export function compressBytesMapZstAdapter(files: Readonly<Record<string, Uint8Array>>): Uint8Array {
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
  let totalBytes = 0;
  for (const name of names) {
    const nameBytes = utf8Bytes(assertSafeRelativePath(name));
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
  try {
    return new Uint8Array(zstdDecompressSync(artifactsZst, { maxOutputLength: MAX_DECOMPRESSED_BYTES }));
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ERR_BUFFER_TOO_LARGE") {
      throw createCapcliError({
        code: DiagCode.E_EGRESS_OVERFLOW,
        remedy: `decompressed bundle archive exceeds ${MAX_DECOMPRESSED_BYTES} bytes`,
        culprit: "engine",
      });
    }
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt bundle archive compression", culprit: "engine" });
  }
};

const parseEntries = (
  raw: Uint8Array,
  startOff: number,
  expectedCount: number | null,
  root: string,
): readonly { readonly filePath: string; readonly bytes: Uint8Array }[] => {
  const files: { readonly filePath: string; readonly bytes: Uint8Array }[] = [];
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
    off += nameLen;
    const bodyLen = readU32(raw, off);
    off += 4;
    if (off + bodyLen > raw.byteLength)
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt archive entry body", culprit: "engine" });
    totalBytes += bodyLen;
    assertEntryCaps(nameLen, bodyLen, totalBytes);
    if (seen.has(safeName))
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `duplicate bundle archive entry ${safeName}`, culprit: "engine" });
    if (previousName.length > 0 && safeName <= previousName) {
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "bundle archive entries are not sorted", culprit: "engine" });
    }
    seen.add(safeName);
    previousName = safeName;
    files.push({ filePath: `${root}/${safeName}`, bytes: raw.slice(off, off + bodyLen) });
    off += bodyLen;
  }
  if (expectedCount !== null && files.length !== expectedCount) {
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: "bundle archive entry count mismatch or trailing garbage",
      culprit: "engine",
    });
  }
  return files;
};

export function unpackBundleZstAdapter(artifactsZst: Uint8Array, destDir: string, opts: UnpackBundleOptions = {}): UnpackedBundle {
  const raw = decompressCapped(artifactsZst);
  const root = resolve(destDir);
  const isV2 = raw.byteLength >= BUNDLE_MAGIC.byteLength + 1 && BUNDLE_MAGIC.every((byte, i) => raw[i] === byte);
  if (isV2) {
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
    return { root, files, format: "v2", legacy: false };
  }
  if (opts.allowLegacy === false)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "legacy bundle archive v1 refused", culprit: "engine" });
  const files = parseEntries(raw, 0, null, root);
  return { root, files, format: "legacy-v1", legacy: true };
}

export function decompressZstAdapter(zstBytes: Uint8Array, maxOutputBytes = 2_147_483_647): Uint8Array {
  try {
    return new Uint8Array(zstdDecompressSync(zstBytes, { maxOutputLength: maxOutputBytes }));
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ERR_BUFFER_TOO_LARGE") {
      throw createCapcliError({
        code: DiagCode.E_EGRESS_OVERFLOW,
        remedy: `decompressed bytes exceed ${maxOutputBytes}`,
        culprit: "engine",
      });
    }
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt zstd bytes", culprit: "engine" });
  }
}
