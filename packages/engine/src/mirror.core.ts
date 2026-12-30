import {
  DiagCode,
  type MirrorHead,
  assertSafeRelativePath,
  canonicalizeJcs,
  createCapcliError,
  decodeFail,
  decodeStruct,
  decodeUtf8,
  errorMessageOfCore,
  isArrayOf,
  mirrorChunkMissingError,
  parseJcs,
  utf8Bytes,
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

export const encodeMirrorHeadCore = (head: MirrorHead): Uint8Array => utf8Bytes(canonicalizeJcs(head));

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const WAL_SALT_RE = /^[0-9a-f]{8}-[0-9a-f]{8}$/;

export function assertMirrorHeadBaseKeyCore(head: MirrorHead, prefix: string): void {
  const expected = buildMirrorBaseKeyCore(prefix, head.gen);
  if (head.base_key !== expected)
    throw createCapcliError({
      code: DiagCode.E_MIRROR_IO,
      remedy: `mirror head base_key ${head.base_key} does not match expected ${expected} for gen ${head.gen}`,
      culprit: "engine",
    });
  if (head.epoch === 0)
    throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "mirror head epoch must be >= 1", culprit: "engine" });
}

export function decodeMirrorHeadExtCore(bytes: Uint8Array): MirrorHeadExtCore {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(decodeUtf8(bytes));
  } catch (err) {
    throw createCapcliError({
      code: DiagCode.E_MIRROR_IO,
      remedy: `corrupt mirror head: ${errorMessageOfCore(err)}`,
      culprit: "engine",
    });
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
            throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "corrupt mirror head wal_salt", culprit: "engine" });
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
          if (!isU32(a) || !isU32(b))
            throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "corrupt mirror head wal_cksum", culprit: "engine" });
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
              throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "corrupt mirror head wal_chunks entry", culprit: "engine" });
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
        throw createCapcliError({
          code: DiagCode.E_MIRROR_IO,
          remedy: `mirror wal chunk gap at offset ${cursor}, next chunk at ${chunk.offset}`,
          culprit: "engine",
        });
      if (!listed.has(chunk.offset)) throw mirrorChunkMissingError(chunk.offset);
      cursor += chunk.bytes;
    }
    if (cursor !== head.wal_bytes)
      throw createCapcliError({
        code: DiagCode.E_MIRROR_IO,
        remedy: `mirror wal chunks total ${cursor} != wal_bytes ${head.wal_bytes}`,
        culprit: "engine",
      });
    return head.wal_chunks;
  }
  const offsets = [...listed.keys()].sort((a, b) => a - b);
  if (offsets.length === 0 || offsets[0] !== 0)
    throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "mirror wal chunks missing at offset 0", culprit: "engine" });
  return offsets.map((offset) => ({ offset, bytes: 0, sha256: "" }));
}

export function assertMirrorWalAssemblyCore(head: MirrorHeadExtCore, assembledBytes: number): void {
  if (assembledBytes !== head.wal_bytes)
    throw createCapcliError({
      code: DiagCode.E_MIRROR_IO,
      remedy: `mirror wal assembly ${assembledBytes} bytes != wal_bytes ${head.wal_bytes}`,
      culprit: "engine",
    });
}
