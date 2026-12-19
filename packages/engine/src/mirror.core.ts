import { type MirrorHead, assertSafeRelativePath, createCapcliError } from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
import type { JcsObject } from "@capcli/protocol";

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
  if (etag.length === 0) throw createCapcliError("E_MIRROR_FENCED", "empty etag for If-Match", "engine");
  return { "if-match": etag };
}

export function assertMirrorIdentityCore(dbInstanceId: string, expectedInstanceId: string): void {
  if (dbInstanceId.length === 0 || dbInstanceId !== expectedInstanceId) {
    throw createCapcliError("E_IDENTITY_MISMATCH", `mirror db id ${dbInstanceId} != ${expectedInstanceId}`, "engine");
  }
}

const reqNonNegInt = (o: JcsObject, k: string): number => {
  const v = o[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || Object.is(v, -0))
    throw createCapcliError("E_MIRROR_IO", `corrupt mirror head ${k}`, "engine");
  return v;
};
const reqStr = (o: JcsObject, k: string): string => {
  const v = o[k];
  if (typeof v !== "string" || v.length === 0) throw createCapcliError("E_MIRROR_IO", `corrupt mirror head ${k}`, "engine");
  return v;
};

export const encodeMirrorHeadCore = (head: MirrorHead): Uint8Array => new TextEncoder().encode(canonicalizeJcs(assertStrictJcs(head)));

export function decodeMirrorHeadCore(bytes: Uint8Array): MirrorHead {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (err) {
    throw createCapcliError("E_MIRROR_IO", `corrupt mirror head: ${err instanceof Error ? err.message : String(err)}`, "engine");
  }
  if (!isJcsObject(parsed)) throw createCapcliError("E_MIRROR_IO", "mirror head must be object", "engine");
  return {
    epoch: reqNonNegInt(parsed, "epoch"),
    holder_id: reqStr(parsed, "holder_id"),
    gen: reqNonNegInt(parsed, "gen"),
    wal_bytes: reqNonNegInt(parsed, "wal_bytes"),
    base_key: reqStr(parsed, "base_key"),
    heartbeat_ts: reqNonNegInt(parsed, "heartbeat_ts"),
  };
}
