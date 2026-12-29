import { DiagCode, createCapcliError, hexOfBytesCore, readU32BeCore, readU32LeCore, writeU32BeCore } from "@capcli/protocol";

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

interface WalHeaderCore {
  readonly salt: string;
  readonly salt1: number;
  readonly salt2: number;
  readonly pageSize: number;
  readonly bigEndianChecksums: boolean;
  readonly checksum: readonly [number, number];
}

export function parseWalHeaderCore(bytes: Uint8Array): WalHeaderCore | null {
  if (bytes.byteLength === 0) return null;
  if (bytes.byteLength < WAL_HEADER_BYTES)
    throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "truncated WAL header", culprit: "engine" });
  const magic = readU32BeCore(bytes, 0);
  if (magic !== WAL_MAGIC_BE && magic !== WAL_MAGIC_LE)
    throw createCapcliError({
      code: DiagCode.E_MIRROR_IO,
      remedy: `bad WAL magic ${hexOfBytesCore(writeU32BeCore(magic))}`,
      culprit: "engine",
    });
  const bigEndianChecksums = magic === WAL_MAGIC_BE;
  const pageSizeRaw = readU32BeCore(bytes, 8);
  const pageSize = pageSizeRaw === 1 ? 65_536 : pageSizeRaw;
  if (pageSize < 512 || pageSize > 65_536 || (pageSize & (pageSize - 1)) !== 0) {
    throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: `bad WAL page size ${pageSizeRaw}`, culprit: "engine" });
  }
  const checksum = checksumRange(bytes, 0, 24, bigEndianChecksums, [0, 0]);
  if (checksum[0] !== readU32BeCore(bytes, 24) || checksum[1] !== readU32BeCore(bytes, 28)) {
    throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "WAL header checksum mismatch", culprit: "engine" });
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
