import {
  DiagCode,
  type JcsObject,
  type MirrorHead,
  assertSafeRelativePath,
  canonicalizeJcs,
  createCapcliError,
  decodeUtf8,
  isArrayOf,
  isJcsObject,
  parseJcs,
  reqNonEmptyStr,
  reqNonNegInt,
  utf8Bytes,
} from "@capcli/protocol";

const trimSlash = (prefix: string): string => prefix.replace(/\/+$/, "");

export const buildMirrorHeadKeyCore = (prefix: string): string => `${trimSlash(prefix)}/head.json`;

export const buildMirrorBaseKeyCore = (prefix: string, gen: number): string =>
  `${trimSlash(prefix)}/base/${String(gen).padStart(10, "0")}.sqlite.zst`;

export const buildMirrorWalChunkKeyCore = (prefix: string, gen: number, seq: number): string =>
  `${trimSlash(prefix)}/wal/${String(gen).padStart(10, "0")}/${String(seq).padStart(16, "0")}.wal.zst`;

export const buildMirrorWalPrefixCore = (prefix: string, gen: number): string =>
  `${trimSlash(prefix)}/wal/${String(gen).padStart(10, "0")}/`;

export const buildMirrorArchiveKeyCore = (prefix: string, filename: string): string =>
  `${trimSlash(prefix)}/archive/${assertSafeRelativePath(filename)}`;

export const buildMirrorIfNoneMatchHeadersCore = (): Readonly<Record<string, string>> => ({ "if-none-match": "*" });

export function buildMirrorIfMatchHeadersCore(etag: string): Readonly<Record<string, string>> {
  if (etag.length === 0) throw createCapcliError({ code: DiagCode.E_MIRROR_FENCED, remedy: "empty etag for If-Match", culprit: "engine" });
  return { "if-match": etag };
}

export function assertMirrorIdentityCore(dbInstanceId: string, expectedInstanceId: string): void {
  if (dbInstanceId.length === 0 || dbInstanceId !== expectedInstanceId) {
    throw createCapcliError({
      code: DiagCode.E_IDENTITY_MISMATCH,
      remedy: `mirror db id ${dbInstanceId} != ${expectedInstanceId}`,
      culprit: "engine",
    });
  }
}

const mirrorField = <T>(fn: (o: JcsObject, k: string) => T, o: JcsObject, k: string): T => {
  try {
    return fn(o, k);
  } catch {
    throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: `corrupt mirror head ${k}`, culprit: "engine" });
  }
};

export const encodeMirrorHeadCore = (head: MirrorHead): Uint8Array => utf8Bytes(canonicalizeJcs(head));

function decodeMirrorHeadCore(bytes: Uint8Array): MirrorHead {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(decodeUtf8(bytes));
  } catch (err) {
    throw createCapcliError({
      code: DiagCode.E_MIRROR_IO,
      remedy: `corrupt mirror head: ${err instanceof Error ? err.message : String(err)}`,
      culprit: "engine",
    });
  }
  if (!isJcsObject(parsed))
    throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "mirror head must be object", culprit: "engine" });
  return {
    epoch: mirrorField(reqNonNegInt, parsed, "epoch"),
    holder_id: mirrorField(reqNonEmptyStr, parsed, "holder_id"),
    gen: mirrorField(reqNonNegInt, parsed, "gen"),
    wal_bytes: mirrorField(reqNonNegInt, parsed, "wal_bytes"),
    base_key: mirrorField(reqNonEmptyStr, parsed, "base_key"),
    heartbeat_ts: mirrorField(reqNonNegInt, parsed, "heartbeat_ts"),
  };
}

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

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const WAL_SALT_RE = /^[0-9a-f]{8}-[0-9a-f]{8}$/;

const mirrorIo = (msg: string): never => {
  throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: msg, culprit: "engine" });
};

const optWalSalt = (o: JcsObject): string | null => {
  const v = o["wal_salt"];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !WAL_SALT_RE.test(v)) return mirrorIo("corrupt mirror head wal_salt");
  return v;
};

const isU32 = (v: number | undefined): v is number => v !== undefined && Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
const optWalCksum = (o: JcsObject): readonly [number, number] | null => {
  const v = o["wal_cksum"];
  if (v === undefined || v === null) return null;
  if (!isArrayOf(v) || v.length !== 2) return mirrorIo("corrupt mirror head wal_cksum");
  const a = v[0];
  const b = v[1];
  if (typeof a !== "number" || typeof b !== "number" || !isU32(a) || !isU32(b)) return mirrorIo("corrupt mirror head wal_cksum");
  return [a, b];
};

const optWalChunks = (o: JcsObject): readonly MirrorWalChunkCore[] => {
  const v = o["wal_chunks"];
  if (v === undefined) return [];
  if (!isArrayOf(v)) return mirrorIo("corrupt mirror head wal_chunks");
  return v.map((entry) => {
    if (!isJcsObject(entry)) return mirrorIo("corrupt mirror head wal_chunks entry");
    for (const key of Object.keys(entry)) {
      if (!["offset", "bytes", "sha256"].includes(key)) return mirrorIo(`corrupt mirror head wal_chunks unknown key ${key}`);
    }
    const offset = mirrorField(reqNonNegInt, entry, "offset");
    const bytes = mirrorField(reqNonNegInt, entry, "bytes");
    const sha256 = mirrorField(reqNonEmptyStr, entry, "sha256");
    if (bytes === 0 || !SHA256_HEX_RE.test(sha256)) return mirrorIo("corrupt mirror head wal_chunks entry");
    return { offset, bytes, sha256 };
  });
};

const MIRROR_HEAD_KEYS: readonly string[] = [
  "epoch",
  "holder_id",
  "gen",
  "wal_bytes",
  "base_key",
  "heartbeat_ts",
  "wal_salt",
  "wal_cksum",
  "wal_page_size",
  "wal_big_endian",
  "wal_chunks",
];

export function assertMirrorHeadBaseKeyCore(head: MirrorHead, prefix: string): void {
  const expected = buildMirrorBaseKeyCore(prefix, head.gen);
  if (head.base_key !== expected) mirrorIo(`mirror head base_key ${head.base_key} does not match expected ${expected} for gen ${head.gen}`);
  if (head.epoch === 0) mirrorIo("mirror head epoch must be >= 1");
}

export function decodeMirrorHeadExtCore(bytes: Uint8Array): MirrorHeadExtCore {
  const base = decodeMirrorHeadCore(bytes);
  const parsed = parseJcs(decodeUtf8(bytes));
  if (!isJcsObject(parsed)) return mirrorIo("mirror head must be object");
  for (const key of Object.keys(parsed)) {
    if (!MIRROR_HEAD_KEYS.includes(key)) return mirrorIo(`corrupt mirror head unknown key ${key}`);
  }
  const obj = parsed;
  const pageSize = obj["wal_page_size"];
  return {
    ...base,
    wal_salt: optWalSalt(obj),
    wal_cksum: optWalCksum(obj),
    wal_page_size: typeof pageSize === "number" && Number.isInteger(pageSize) && pageSize >= 0 ? pageSize : 0,
    wal_big_endian: obj["wal_big_endian"] === true,
    wal_chunks: optWalChunks(obj),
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
      if (chunk.offset !== cursor) mirrorIo(`mirror wal chunk gap at offset ${cursor}, next chunk at ${chunk.offset}`);
      if (!listed.has(chunk.offset)) mirrorIo(`mirror wal chunk missing at offset ${chunk.offset}`);
      cursor += chunk.bytes;
    }
    if (cursor !== head.wal_bytes) mirrorIo(`mirror wal chunks total ${cursor} != wal_bytes ${head.wal_bytes}`);
    return head.wal_chunks;
  }
  const offsets = [...listed.keys()].sort((a, b) => a - b);
  if (offsets.length === 0 || offsets[0] !== 0) mirrorIo("mirror wal chunks missing at offset 0");
  return offsets.map((offset) => ({ offset, bytes: 0, sha256: "" }));
}

export function assertMirrorWalAssemblyCore(head: MirrorHeadExtCore, assembledBytes: number): void {
  if (assembledBytes !== head.wal_bytes) mirrorIo(`mirror wal assembly ${assembledBytes} bytes != wal_bytes ${head.wal_bytes}`);
}
