import {
  DiagCode,
  type MirrorHead,
  SHA256_HEX_RE,
  assertSafeRelativePath,
  canonicalizeJcs,
  decodeFail,
  decodeStruct,
  decodeUtf8,
  errorMessageOfCore,
  failCore,
  hexOfBytesCore,
  isArrayOf,
  mirrorChunkMissingError,
  parseJcs,
  readU32BeCore,
  readU32LeCore,
  utf8Bytes,
  writeU32BeCore,
} from "@capcli/protocol";

export interface MirrorWalChunkCore {
  readonly offset: number;
  readonly bytes: number;
  readonly sha256: string;
}

export interface MirrorHeadExtCore extends MirrorHead {
  readonly wal_salt: string | null;
  readonly wal_cksum: readonly [number, number] | null;
  readonly wal_page_size: number;
  readonly wal_big_endian: boolean;
  readonly wal_chunks: readonly MirrorWalChunkCore[];
}

const trimSlash = (prefix: string): string => prefix.replace(/\/+$/, "");
const padGen = (gen: number): string => String(gen).padStart(10, "0");
const genKeyCore = (prefix: string, dir: string, gen: number, suffix: string): string =>
  `${trimSlash(prefix)}/${dir}/${padGen(gen)}${suffix}`;

export const buildMirrorHeadKeyCore = (prefix: string): string => `${trimSlash(prefix)}/head.json`;

export const buildMirrorBaseKeyCore = (prefix: string, gen: number): string => genKeyCore(prefix, "base", gen, ".sqlite.zst");

export const buildMirrorWalChunkKeyCore = (prefix: string, gen: number, seq: number): string =>
  `${trimSlash(prefix)}/wal/${padGen(gen)}/${String(seq).padStart(16, "0")}.wal.zst`;

export const buildMirrorWalPrefixCore = (prefix: string, gen: number): string => genKeyCore(prefix, "wal", gen, "/");

export const buildMirrorArchiveKeyCore = (prefix: string, filename: string): string =>
  `${trimSlash(prefix)}/archive/${assertSafeRelativePath(filename)}`;

export const buildMirrorIfNoneMatchHeadersCore = (): Readonly<Record<string, string>> => ({ "if-none-match": "*" });

export function buildMirrorIfMatchHeadersCore(etag: string): Readonly<Record<string, string>> {
  if (etag.length === 0) failCore(DiagCode.E_MIRROR_FENCED, "empty etag for If-Match", "engine");
  return { "if-match": etag };
}

export function assertMirrorIdentityCore(dbInstanceId: string, expectedInstanceId: string): void {
  if (dbInstanceId.length === 0 || dbInstanceId !== expectedInstanceId) {
    failCore(DiagCode.E_IDENTITY_MISMATCH, `mirror db id ${dbInstanceId} != ${expectedInstanceId}`, "engine");
  }
}

export const encodeMirrorHeadCore = (head: MirrorHead): Uint8Array => utf8Bytes(canonicalizeJcs(head));

const WAL_SALT_RE = /^[0-9a-f]{8}-[0-9a-f]{8}$/;

export function assertMirrorHeadBaseKeyCore(head: MirrorHead, prefix: string): void {
  const expected = buildMirrorBaseKeyCore(prefix, head.gen);
  if (head.base_key !== expected)
    failCore(
      DiagCode.E_MIRROR_IO,
      `mirror head base_key ${head.base_key} does not match expected ${expected} for gen ${head.gen}`,
      "engine",
    );
  if (head.epoch === 0) failCore(DiagCode.E_MIRROR_IO, "mirror head epoch must be >= 1", "engine");
}

export function decodeMirrorHeadExtCore(bytes: Uint8Array): MirrorHeadExtCore {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(decodeUtf8(bytes));
  } catch (err) {
    failCore(DiagCode.E_MIRROR_IO, `corrupt mirror head: ${errorMessageOfCore(err)}`, "engine");
  }
  const head = decodeStruct(
    parsed,
    {
      epoch: { kind: "int", min: 0 },
      holder_id: { kind: "string", non_empty: true },
      gen: { kind: "int", min: 0 },
      wal_bytes: { kind: "int", min: 0 },
      base_key: { kind: "string", non_empty: true },
      heartbeat_ts: { kind: "int", min: 0 },
      wal_salt: {
        kind: "custom",
        optional: true,
        nullable: true,
        decode: (value) => {
          if (typeof value !== "string" || !WAL_SALT_RE.test(value))
            failCore(DiagCode.E_MIRROR_IO, "corrupt mirror head wal_salt", "engine");
          return value;
        },
      },
      wal_cksum: {
        kind: "custom",
        optional: true,
        nullable: true,
        decode: (value): readonly [number, number] => {
          const a = isArrayOf(value) && value.length === 2 ? value[0] : undefined;
          const b = isArrayOf(value) && value.length === 2 ? value[1] : undefined;
          const isU32 = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
          if (!isU32(a) || !isU32(b)) failCore(DiagCode.E_MIRROR_IO, "corrupt mirror head wal_cksum", "engine");
          return [a, b];
        },
      },
      wal_page_size: {
        kind: "custom",
        optional: true,
        decode: (value) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0),
      },
      wal_big_endian: { kind: "custom", optional: true, decode: (value) => value === true },
      wal_chunks: {
        kind: "array",
        optional: true,
        items: {
          kind: "custom",
          decode: (value): MirrorWalChunkCore => {
            const chunk = decodeStruct(
              value,
              {
                offset: { kind: "int", min: 0 },
                bytes: { kind: "int", min: 0 },
                sha256: { kind: "string", non_empty: true },
              },
              {
                label: "mirror head wal_chunks entry",
                fail: decodeFail(DiagCode.E_MIRROR_IO, "engine", "corrupt "),
              },
            );
            if (chunk.bytes === 0 || !SHA256_HEX_RE.test(chunk.sha256))
              failCore(DiagCode.E_MIRROR_IO, "corrupt mirror head wal_chunks entry", "engine");
            return chunk;
          },
        },
      },
    },
    {
      label: "mirror head",
      fail: decodeFail(DiagCode.E_MIRROR_IO, "engine", "corrupt "),
    },
  );
  return {
    epoch: head.epoch,
    holder_id: head.holder_id,
    gen: head.gen,
    wal_bytes: head.wal_bytes,
    base_key: head.base_key,
    heartbeat_ts: head.heartbeat_ts,
    wal_salt: head.wal_salt ?? null,
    wal_cksum: head.wal_cksum ?? null,
    wal_page_size: head.wal_page_size ?? 0,
    wal_big_endian: head.wal_big_endian ?? false,
    wal_chunks: head.wal_chunks ?? [],
  };
}

export const normalizeMirrorHeadCore = (head: MirrorHead): MirrorHeadExtCore => decodeMirrorHeadExtCore(encodeMirrorHeadCore(head));

export const freshMirrorHeadCore = (head: MirrorHead): MirrorHeadExtCore => ({
  ...head,
  wal_salt: null,
  wal_cksum: null,
  wal_page_size: 0,
  wal_big_endian: false,
  wal_chunks: [],
});

function parseMirrorWalChunkOffsetCore(key: string): number | null {
  const name = key.split("/").pop() ?? "";
  const match = /^(\d{16})\.wal\.zst$/.exec(name);
  return match?.[1] === undefined ? null : Number.parseInt(match[1], 10);
}

export function planMirrorWalClaimCore(head: MirrorHeadExtCore, listedKeys: readonly string[]): readonly MirrorWalChunkCore[] {
  const listed = new Map<number, string>();
  for (const key of listedKeys) {
    const offset = parseMirrorWalChunkOffsetCore(key);
    if (offset !== null && offset < head.wal_bytes) listed.set(offset, key);
  }
  if (head.wal_bytes === 0) return [];
  if (head.wal_chunks.length > 0) {
    let cursor = 0;
    for (const chunk of head.wal_chunks) {
      if (chunk.offset !== cursor)
        failCore(DiagCode.E_MIRROR_IO, `mirror wal chunk gap at offset ${cursor}, next chunk at ${chunk.offset}`, "engine");
      if (!listed.has(chunk.offset)) throw mirrorChunkMissingError(chunk.offset);
      cursor += chunk.bytes;
    }
    if (cursor !== head.wal_bytes)
      failCore(DiagCode.E_MIRROR_IO, `mirror wal chunks total ${cursor} != wal_bytes ${head.wal_bytes}`, "engine");
    return head.wal_chunks;
  }
  const offsets = [...listed.keys()].sort((a, b) => a - b);
  if (offsets.length === 0 || offsets[0] !== 0) failCore(DiagCode.E_MIRROR_IO, "mirror wal chunks missing at offset 0", "engine");
  return offsets.map((offset) => ({ offset, bytes: 0, sha256: "" }));
}

export function assertMirrorWalAssemblyCore(head: MirrorHeadExtCore, assembledBytes: number): void {
  if (assembledBytes !== head.wal_bytes)
    failCore(DiagCode.E_MIRROR_IO, `mirror wal assembly ${assembledBytes} bytes != wal_bytes ${head.wal_bytes}`, "engine");
}

type WalScanStatus = "empty" | "ok" | "partial" | "corrupt";

interface WalScanResultCore {
  readonly status: WalScanStatus;
  readonly committedBytes: number;
  readonly salt: string | null;
  readonly pageSize: number;
  readonly frameCount: number;
  readonly commitCount: number;
  readonly checksum: readonly [number, number] | null;
}

interface WalScanInitCore {
  readonly salt: string;
  readonly pageSize: number;
  readonly checksum: readonly [number, number];
  readonly bigEndianChecksums: boolean;
}

const WAL_MAGIC_LE = 0x377f0682;
const WAL_MAGIC_BE = 0x377f0683;
const WAL_HEADER_BYTES = 32;
const WAL_FRAME_HEADER_BYTES = 24;

const walSaltOfCore = (salt1: number, salt2: number): string =>
  `${hexOfBytesCore(writeU32BeCore(salt1))}-${hexOfBytesCore(writeU32BeCore(salt2))}`;

const wordAt = (bytes: Uint8Array, offset: number, bigEndian: boolean): number =>
  bigEndian ? readU32BeCore(bytes, offset) : readU32LeCore(bytes, offset);

const checksumRange = (
  bytes: Uint8Array,
  start: number,
  length: number,
  bigEndian: boolean,
  init: readonly [number, number],
): readonly [number, number] => {
  let s1 = init[0] >>> 0;
  let s2 = init[1] >>> 0;
  for (let i = start; i < start + length; i += 8) {
    s1 = (s1 + wordAt(bytes, i, bigEndian) + s2) >>> 0;
    s2 = (s2 + wordAt(bytes, i + 4, bigEndian) + s1) >>> 0;
  }
  return [s1, s2];
};

interface WalHeaderCore extends WalScanInitCore {
  readonly salt1: number;
  readonly salt2: number;
}

export function parseWalHeaderCore(bytes: Uint8Array): WalHeaderCore | null {
  if (bytes.byteLength === 0) return null;
  if (bytes.byteLength < WAL_HEADER_BYTES) failCore(DiagCode.E_MIRROR_IO, "truncated WAL header", "engine");
  const magic = readU32BeCore(bytes, 0);
  if (magic !== WAL_MAGIC_BE && magic !== WAL_MAGIC_LE)
    failCore(DiagCode.E_MIRROR_IO, `bad WAL magic ${hexOfBytesCore(writeU32BeCore(magic))}`, "engine");
  const bigEndianChecksums = magic === WAL_MAGIC_BE;
  const pageSizeRaw = readU32BeCore(bytes, 8);
  const pageSize = pageSizeRaw === 1 ? 65_536 : pageSizeRaw;
  if (pageSize < 512 || pageSize > 65_536 || (pageSize & (pageSize - 1)) !== 0) {
    failCore(DiagCode.E_MIRROR_IO, `bad WAL page size ${pageSizeRaw}`, "engine");
  }
  const checksum = checksumRange(bytes, 0, 24, bigEndianChecksums, [0, 0]);
  if (checksum[0] !== readU32BeCore(bytes, 24) || checksum[1] !== readU32BeCore(bytes, 28)) {
    failCore(DiagCode.E_MIRROR_IO, "WAL header checksum mismatch", "engine");
  }
  const salt1 = readU32BeCore(bytes, 16);
  const salt2 = readU32BeCore(bytes, 20);
  return { salt: walSaltOfCore(salt1, salt2), salt1, salt2, pageSize, bigEndianChecksums, checksum };
}

const emptyScan = (status: WalScanStatus, salt: string | null, pageSize: number): WalScanResultCore => ({
  status,
  committedBytes: 0,
  salt,
  pageSize,
  frameCount: 0,
  commitCount: 0,
  checksum: null,
});

interface ScanContext {
  readonly salt: string | null;
  readonly salt1: number;
  readonly salt2: number;
  readonly pageSize: number;
  readonly bigEndian: boolean;
  readonly startOffset: number;
  readonly initChecksum: readonly [number, number];
}

const scanContextOf = (bytes: Uint8Array, init?: WalScanInitCore): ScanContext => {
  if (init !== undefined) {
    return {
      salt: init.salt,
      salt1: Number.parseInt(init.salt.slice(0, 8), 16),
      salt2: Number.parseInt(init.salt.slice(9, 17), 16),
      pageSize: init.pageSize,
      bigEndian: init.bigEndianChecksums,
      startOffset: 0,
      initChecksum: init.checksum,
    };
  }
  const header = parseWalHeaderCore(bytes);
  return {
    salt: header?.salt ?? null,
    salt1: header?.salt1 ?? 0,
    salt2: header?.salt2 ?? 0,
    pageSize: header?.pageSize ?? 0,
    bigEndian: header?.bigEndianChecksums ?? true,
    startOffset: WAL_HEADER_BYTES,
    initChecksum: header?.checksum ?? [0, 0],
  };
};

interface FrameStep {
  readonly ok: boolean;
  readonly status: WalScanStatus;
  readonly checksum: readonly [number, number];
  readonly isCommit: boolean;
}

const stepFrame = (
  bytes: Uint8Array,
  offset: number,
  ctx: ScanContext,
  checksum: readonly [number, number],
  seenFrames: number,
): FrameStep => {
  if (readU32BeCore(bytes, offset + 8) !== ctx.salt1 || readU32BeCore(bytes, offset + 12) !== ctx.salt2) {
    return { ok: false, status: seenFrames === 0 ? "corrupt" : "partial", checksum, isCommit: false };
  }
  const afterHeader = checksumRange(bytes, offset, 8, ctx.bigEndian, checksum);
  const afterPage = checksumRange(bytes, offset + WAL_FRAME_HEADER_BYTES, ctx.pageSize, ctx.bigEndian, afterHeader);
  if (afterPage[0] !== readU32BeCore(bytes, offset + 16) || afterPage[1] !== readU32BeCore(bytes, offset + 20)) {
    return { ok: false, status: "corrupt", checksum, isCommit: false };
  }
  return { ok: true, status: "ok", checksum: afterPage, isCommit: readU32BeCore(bytes, offset + 4) !== 0 };
};

export function scanWalCore(bytes: Uint8Array, init?: WalScanInitCore): WalScanResultCore {
  if (bytes.byteLength === 0) return emptyScan("empty", init?.salt ?? null, init?.pageSize ?? 0);
  const ctx = scanContextOf(bytes, init);
  const frameBytes = WAL_FRAME_HEADER_BYTES + ctx.pageSize;
  let offset = ctx.startOffset;
  let checksum = ctx.initChecksum;
  let committedBytes = 0;
  let committedChecksum: readonly [number, number] | null = null;
  let frameCount = 0;
  let commitCount = 0;
  let status: WalScanStatus = "ok";
  while (offset < bytes.byteLength) {
    if (bytes.byteLength - offset < frameBytes) {
      status = "partial";
      break;
    }
    const step = stepFrame(bytes, offset, ctx, checksum, frameCount);
    if (!step.ok) {
      status = step.status;
      break;
    }
    checksum = step.checksum;
    frameCount += 1;
    offset += frameBytes;
    if (step.isCommit) {
      commitCount += 1;
      committedBytes = offset;
      committedChecksum = checksum;
    }
  }
  if (status === "ok" && committedBytes < bytes.byteLength) status = "partial";
  return { status, committedBytes, salt: ctx.salt, pageSize: ctx.pageSize, frameCount, commitCount, checksum: committedChecksum };
}
