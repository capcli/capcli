import { resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { ARCHIVE_LIMITS, assertSafeRelativePath, concatBytes, createCapcliError } from "@capcli/protocol";

const BUNDLE_MAGIC = new TextEncoder().encode("CAPBNDL");
const BUNDLE_VERSION = 2;
const MAX_ENTRY_NAME_BYTES = 1_024;
const MAX_ENTRY_BYTES = 33_554_432;
const MAX_TOTAL_BYTES = 67_108_864;
const MAX_DECOMPRESSED_BYTES = MAX_TOTAL_BYTES + ARCHIVE_LIMITS.MAX_FILES * (MAX_ENTRY_NAME_BYTES + 8) + 64;
const MAX_COMPRESSED_BYTES = MAX_DECOMPRESSED_BYTES + 1_048_576;

export interface UnpackedBundle {
  readonly root: string;
  readonly files: readonly { readonly filePath: string; readonly bytes: Uint8Array }[];
  readonly format: "v2" | "legacy-v1";
  readonly legacy: boolean;
}

export interface UnpackBundleOptions {
  readonly allowLegacy?: boolean | undefined;
}

const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
};

const readU32 = (buf: Uint8Array, off: number): number => {
  if (off + 4 > buf.byteLength) throw createCapcliError("E_SCHEMA_DRIFT", "truncated bundle archive", "engine");
  return new DataView(buf.buffer, buf.byteOffset + off, 4).getUint32(0, false);
};

const assertEntryCaps = (nameBytes: number, bodyBytes: number, totalBytes: number): void => {
  if (nameBytes === 0 || nameBytes > MAX_ENTRY_NAME_BYTES) {
    throw createCapcliError("E_SCHEMA_DRIFT", "bundle archive entry name size out of bounds", "engine");
  }
  if (bodyBytes > MAX_ENTRY_BYTES) {
    throw createCapcliError(
      "E_EGRESS_OVERFLOW",
      `bundle archive entry exceeds ${MAX_ENTRY_BYTES} bytes`,
      "engine",
      bodyBytes,
      MAX_ENTRY_BYTES,
    );
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    throw createCapcliError("E_EGRESS_OVERFLOW", `bundle archive exceeds ${MAX_TOTAL_BYTES} bytes`, "engine", totalBytes, MAX_TOTAL_BYTES);
  }
};

export function compressBytesMapZstAdapter(files: Readonly<Record<string, Uint8Array>>): Uint8Array {
  const names = Object.keys(files).sort();
  if (names.length > ARCHIVE_LIMITS.MAX_FILES) {
    throw createCapcliError(
      "E_EGRESS_OVERFLOW",
      `bundle archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} entries`,
      "engine",
      names.length,
      ARCHIVE_LIMITS.MAX_FILES,
    );
  }
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [BUNDLE_MAGIC, new Uint8Array([BUNDLE_VERSION]), u32(names.length)];
  let totalBytes = 0;
  for (const name of names) {
    const nameBytes = enc.encode(assertSafeRelativePath(name));
    const body = files[name] ?? new Uint8Array();
    totalBytes += body.byteLength;
    assertEntryCaps(nameBytes.byteLength, body.byteLength, totalBytes);
    chunks.push(u32(nameBytes.byteLength), nameBytes, u32(body.byteLength), body);
  }
  return compressBytesZstAdapter(concatBytes(chunks));
}

const zstdFrameFail = (): never => {
  throw createCapcliError("E_SCHEMA_DRIFT", "trailing garbage after zstd frame", "engine");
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
    throw createCapcliError(
      "E_EGRESS_OVERFLOW",
      `compressed bundle archive exceeds ${MAX_COMPRESSED_BYTES} bytes`,
      "engine",
      artifactsZst.byteLength,
      MAX_COMPRESSED_BYTES,
    );
  }
  assertSingleZstdFrame(artifactsZst);
  try {
    return new Uint8Array(zstdDecompressSync(artifactsZst, { maxOutputLength: MAX_DECOMPRESSED_BYTES }));
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ERR_BUFFER_TOO_LARGE") {
      throw createCapcliError("E_EGRESS_OVERFLOW", `decompressed bundle archive exceeds ${MAX_DECOMPRESSED_BYTES} bytes`, "engine");
    }
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt bundle archive compression", "engine");
  }
};

const parseEntries = (
  raw: Uint8Array,
  startOff: number,
  expectedCount: number | null,
  root: string,
): readonly { readonly filePath: string; readonly bytes: Uint8Array }[] => {
  const dec = new TextDecoder("utf-8", { fatal: true });
  const files: { readonly filePath: string; readonly bytes: Uint8Array }[] = [];
  const seen = new Set<string>();
  let off = startOff;
  let totalBytes = 0;
  let previousName = "";
  while (off < raw.byteLength) {
    if (files.length >= ARCHIVE_LIMITS.MAX_FILES) {
      throw createCapcliError("E_EGRESS_OVERFLOW", `bundle archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} entries`, "engine");
    }
    const nameLen = readU32(raw, off);
    off += 4;
    if (off + nameLen > raw.byteLength) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt archive entry name", "engine");
    const safeName = assertSafeRelativePath(dec.decode(raw.subarray(off, off + nameLen)));
    off += nameLen;
    const bodyLen = readU32(raw, off);
    off += 4;
    if (off + bodyLen > raw.byteLength) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt archive entry body", "engine");
    totalBytes += bodyLen;
    assertEntryCaps(nameLen, bodyLen, totalBytes);
    if (seen.has(safeName)) throw createCapcliError("E_SCHEMA_DRIFT", `duplicate bundle archive entry ${safeName}`, "engine");
    if (previousName.length > 0 && safeName <= previousName) {
      throw createCapcliError("E_SCHEMA_DRIFT", "bundle archive entries are not sorted", "engine");
    }
    seen.add(safeName);
    previousName = safeName;
    files.push({ filePath: `${root}/${safeName}`, bytes: raw.slice(off, off + bodyLen) });
    off += bodyLen;
  }
  if (expectedCount !== null && files.length !== expectedCount) {
    throw createCapcliError("E_SCHEMA_DRIFT", "bundle archive entry count mismatch or trailing garbage", "engine");
  }
  return files;
};

export function unpackBundleZstAdapter(artifactsZst: Uint8Array, destDir: string, opts: UnpackBundleOptions = {}): UnpackedBundle {
  const raw = decompressCapped(artifactsZst);
  const root = resolve(destDir);
  const isV2 = raw.byteLength >= BUNDLE_MAGIC.byteLength + 1 && BUNDLE_MAGIC.every((byte, i) => raw[i] === byte);
  if (isV2) {
    if (raw[BUNDLE_MAGIC.byteLength] !== BUNDLE_VERSION) {
      throw createCapcliError("E_SCHEMA_DRIFT", `unsupported bundle archive version ${raw[BUNDLE_MAGIC.byteLength] ?? -1}`, "engine");
    }
    const count = readU32(raw, BUNDLE_MAGIC.byteLength + 1);
    if (count > ARCHIVE_LIMITS.MAX_FILES) {
      throw createCapcliError(
        "E_EGRESS_OVERFLOW",
        `bundle archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} entries`,
        "engine",
        count,
        ARCHIVE_LIMITS.MAX_FILES,
      );
    }
    const files = parseEntries(raw, BUNDLE_MAGIC.byteLength + 5, count, root);
    return { root, files, format: "v2", legacy: false };
  }
  if (opts.allowLegacy === false) throw createCapcliError("E_SCHEMA_DRIFT", "legacy bundle archive v1 refused", "engine");
  const files = parseEntries(raw, 0, null, root);
  return { root, files, format: "legacy-v1", legacy: true };
}

export function compressBytesZstAdapter(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(Bun.zstdCompressSync(bytes));
}

export function decompressZstAdapter(zstBytes: Uint8Array, maxOutputBytes = 2_147_483_647): Uint8Array {
  try {
    return new Uint8Array(zstdDecompressSync(zstBytes, { maxOutputLength: maxOutputBytes }));
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ERR_BUFFER_TOO_LARGE") {
      throw createCapcliError("E_EGRESS_OVERFLOW", `decompressed bytes exceed ${maxOutputBytes}`, "engine");
    }
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt zstd bytes", "engine");
  }
}
