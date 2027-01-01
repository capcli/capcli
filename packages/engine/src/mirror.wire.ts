import {
  CapcliDomainError,
  DiagCode,
  type MirrorConfig,
  type MirrorHead,
  type MirrorLease,
  createCapcliError,
  mirrorChunkMissingError,
} from "@capcli/protocol";
import { sha256Bytes, zstdCompressBytes, zstdDecompressBytesCapped } from "@capcli/runtime";
import { fileExists, readFileBytes, unlinkFile, writeAtomicBytes } from "@capcli/runtime";
import { newTraceId, rename as renameDbFile } from "@capcli/runtime";
import type { MirrorBinding, S3Deps } from "./driver.types.js";

import {
  type MirrorHeadExtCore,
  assertMirrorHeadBaseKeyCore,
  assertMirrorIdentityCore,
  assertMirrorWalAssemblyCore,
  buildMirrorBaseKeyCore,
  buildMirrorHeadKeyCore,
  buildMirrorIfMatchHeadersCore,
  buildMirrorIfNoneMatchHeadersCore,
  buildMirrorWalChunkKeyCore,
  buildMirrorWalPrefixCore,
  decodeMirrorHeadExtCore,
  encodeMirrorHeadCore,
  freshMirrorHeadCore,
  normalizeMirrorHeadCore,
  planMirrorWalClaimCore,
} from "./mirror.core.js";
import { s3DeleteObject, s3GetObject, s3ListKeys, s3PutObject } from "./s3.wire.js";
import {
  acquireDbReplacementLocks,
  checkpointSqliteTruncate,
  readDbInstanceId,
  unlinkStaleWalSidecars,
  vacuumDbFileInto,
  verifyDbFile,
} from "./sqlite-file.wire.js";
import { openEngineStore } from "./store-boot.wire.js";

import { armMirrorWriteLease, disarmMirrorWriteLease, mirrorSyncEnabledForStore } from "./store-txn.wire.js";
import type { EngineStore } from "./store.types.js";
import { latchMirrorFenceOnError } from "./store.wire.js";

import { parseWalHeaderCore, scanWalCore } from "./wal.core.js";
import { readWalSegment, writeWalFile } from "./wal.wire.js";
const MAX_DB_SNAPSHOT_BYTES = 2 ** 31;
const isFenced = (err: Error | null): boolean => err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_MIRROR_FENCED;
function vacuumSnapshotBytes(db: string): Uint8Array {
  const tmp = `${db}.vacuum-${newTraceId()}.tmp`;
  unlinkFile(tmp);
  unlinkStaleWalSidecars(tmp);
  try {
    vacuumDbFileInto(db, tmp);
    return readFileBytes(tmp, { maxBytes: MAX_DB_SNAPSHOT_BYTES });
  } finally {
    unlinkFile(tmp);
    unlinkStaleWalSidecars(tmp);
  }
}
async function putImmutableObject(url: string, rawBytes: Uint8Array, s3: S3Deps): Promise<boolean> {
  const compressed = zstdCompressBytes(rawBytes);
  try {
    const etag = await s3PutObject(url, buildMirrorIfNoneMatchHeadersCore(), compressed, s3);
    if (etag === null || etag.length === 0)
      throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: `mirror PUT missing etag ${url}`, culprit: "engine" });
    return true;
  } catch (err) {
    if (!isFenced(err instanceof Error ? err : null)) throw err;
    const existing = await s3GetObject(url, {}, s3);
    if (existing === null)
      throw createCapcliError({ code: DiagCode.E_MIRROR_FENCED, remedy: `mirror object vanished after 412 ${url}`, culprit: "engine" });
    if (sha256Bytes(zstdDecompressBytesCapped(existing.bytes, 2_147_483_647)) !== sha256Bytes(rawBytes)) {
      throw createCapcliError({
        code: DiagCode.E_MIRROR_FENCED,
        remedy: `divergent mirror object already exists ${url}`,
        culprit: "engine",
      });
    }
    return false;
  }
}
export async function refreshMirrorHeartbeat(cfg: MirrorConfig, lease: MirrorLease, now: number, s3: S3Deps): Promise<MirrorLease> {
  if (lease.etag.length === 0)
    throw createCapcliError({ code: DiagCode.E_MIRROR_FENCED, remedy: "mirror lease missing etag", culprit: "engine" });
  const nextHead: MirrorHeadExtCore = { ...normalizeMirrorHeadCore(lease.head), heartbeat_ts: now };
  const nextEtag = await s3PutObject(
    buildMirrorHeadKeyCore(cfg.uri),
    buildMirrorIfMatchHeadersCore(lease.etag),
    encodeMirrorHeadCore(nextHead),
    s3,
  );
  if (nextEtag === null || nextEtag.length === 0)
    throw createCapcliError({ code: DiagCode.E_MIRROR_FENCED, remedy: "mirror heartbeat PUT missing etag", culprit: "engine" });
  return { head: nextHead, etag: nextEtag };
}
export async function initMirrorSeed(cfg: MirrorConfig, db: string, id: string, now: number, s3: S3Deps): Promise<MirrorLease> {
  const baseKey = buildMirrorBaseKeyCore(cfg.uri, 0);
  await putImmutableObject(baseKey, vacuumSnapshotBytes(db), s3);
  const head = freshMirrorHeadCore({ epoch: 1, holder_id: id, gen: 0, wal_bytes: 0, base_key: baseKey, heartbeat_ts: now });
  const headEtag = await s3PutObject(buildMirrorHeadKeyCore(cfg.uri), buildMirrorIfNoneMatchHeadersCore(), encodeMirrorHeadCore(head), s3);
  if (headEtag === null || headEtag.length === 0)
    throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "mirror head PUT missing etag", culprit: "engine" });
  return { head, etag: headEtag };
}
export async function flushMirrorCheckpoint(
  cfg: MirrorConfig,
  db: string,
  lease: MirrorLease,
  now: number,
  s3: S3Deps,
): Promise<MirrorLease> {
  checkpointSqliteTruncate(db);
  const head = normalizeMirrorHeadCore(lease.head);
  const baseUrl = buildMirrorBaseKeyCore(cfg.uri, head.gen + 1);
  const created = await putImmutableObject(baseUrl, vacuumSnapshotBytes(db), s3);
  try {
    const next = freshMirrorHeadCore({ ...head, gen: head.gen + 1, wal_bytes: 0, base_key: baseUrl });
    return await refreshMirrorHeartbeat(cfg, { head: next, etag: lease.etag }, now, s3);
  } catch (err) {
    if (isFenced(err instanceof Error ? err : null) && created) await s3DeleteObject(baseUrl, s3);
    throw err;
  }
}
const shipNeedsResync = (head: MirrorHeadExtCore, segmentSize: number, headerSalt: string): boolean =>
  segmentSize < head.wal_bytes ||
  (head.wal_salt !== null && head.wal_salt !== headerSalt) ||
  (head.wal_bytes > 0 && (head.wal_salt === null || head.wal_cksum === null));
export async function shipWalChunks(cfg: MirrorConfig, db: string, lease: MirrorLease, now: number, s3: S3Deps): Promise<MirrorLease> {
  const head = normalizeMirrorHeadCore(lease.head);
  const segment = readWalSegment(db, head.wal_bytes);
  if (segment.size === 0) return head.wal_bytes === 0 ? lease : flushMirrorCheckpoint(cfg, db, lease, now, s3);
  const header = parseWalHeaderCore(segment.header);
  if (header === null) return lease;
  if (shipNeedsResync(head, segment.size, header.salt)) return flushMirrorCheckpoint(cfg, db, lease, now, s3);
  const scan =
    head.wal_bytes === 0
      ? scanWalCore(segment.delta)
      : scanWalCore(segment.delta, {
          salt: header.salt,
          pageSize: header.pageSize,
          checksum: head.wal_cksum ?? [0, 0],
          bigEndianChecksums: header.bigEndianChecksums,
        });
  if (scan.status === "corrupt")
    throw createCapcliError({
      code: DiagCode.E_MIRROR_IO,
      remedy: "local WAL corrupt before commit boundary; refusing to ship",
      culprit: "engine",
    });
  if (scan.commitCount === 0 || scan.committedBytes === 0 || scan.checksum === null) return lease;
  const chunk = segment.delta.subarray(0, scan.committedBytes);
  const sha256 = sha256Bytes(chunk);
  await putImmutableObject(buildMirrorWalChunkKeyCore(cfg.uri, head.gen, head.wal_bytes), chunk, s3);
  const nextHead: MirrorHeadExtCore = {
    ...head,
    wal_bytes: head.wal_bytes + chunk.byteLength,
    wal_salt: header.salt,
    wal_cksum: scan.checksum,
    wal_page_size: header.pageSize,
    wal_big_endian: header.bigEndianChecksums,
    wal_chunks: [...(head.wal_bytes === 0 ? [] : head.wal_chunks), { offset: head.wal_bytes, bytes: chunk.byteLength, sha256 }],
  };
  return refreshMirrorHeartbeat(cfg, { head: nextHead, etag: lease.etag }, now, s3);
}
async function fetchClaimChunkRaw(
  cfg: MirrorConfig,
  head: MirrorHeadExtCore,
  chunk: MirrorHeadExtCore["wal_chunks"][number],
  s3: S3Deps,
): Promise<Uint8Array> {
  const obj = await s3GetObject(buildMirrorWalChunkKeyCore(cfg.uri, head.gen, chunk.offset), {}, s3);
  if (obj === null) throw mirrorChunkMissingError(chunk.offset);
  const raw = zstdDecompressBytesCapped(obj.bytes, 2_147_483_647);
  if (chunk.bytes > 0 && raw.byteLength !== chunk.bytes) {
    throw createCapcliError({
      code: DiagCode.E_MIRROR_IO,
      remedy: `mirror wal chunk at ${chunk.offset} has ${raw.byteLength} bytes, head says ${chunk.bytes}`,
      culprit: "engine",
    });
  }
  if (chunk.sha256.length > 0 && sha256Bytes(raw) !== chunk.sha256) {
    throw createCapcliError({
      code: DiagCode.E_MIRROR_IO,
      remedy: `mirror wal chunk sha256 mismatch at offset ${chunk.offset}`,
      culprit: "engine",
    });
  }
  return raw;
}
async function assembleClaimWal(cfg: MirrorConfig, head: MirrorHeadExtCore, s3: S3Deps): Promise<Uint8Array> {
  const listed = await s3ListKeys(buildMirrorWalPrefixCore(cfg.uri, head.gen), s3);
  const plan = planMirrorWalClaimCore(head, listed);
  const parts: Uint8Array[] = [];
  let cursor = 0;
  for (const chunk of plan) {
    if (chunk.offset !== cursor)
      throw createCapcliError({
        code: DiagCode.E_MIRROR_IO,
        remedy: `mirror wal chunk gap at ${cursor}, next at ${chunk.offset}`,
        culprit: "engine",
      });
    const raw = await fetchClaimChunkRaw(cfg, head, chunk, s3);
    parts.push(raw);
    cursor += raw.byteLength;
  }
  assertMirrorWalAssemblyCore(head, cursor);
  const assembled = new Uint8Array(cursor);
  let at = 0;
  for (const part of parts) {
    assembled.set(part, at);
    at += part.byteLength;
  }
  if (cursor === 0) return assembled;
  const scan = scanWalCore(assembled);
  if (head.wal_salt !== null && scan.salt !== head.wal_salt) {
    throw createCapcliError({
      code: DiagCode.E_MIRROR_IO,
      remedy: `mirror wal salt ${scan.salt} != head wal_salt ${head.wal_salt}`,
      culprit: "engine",
    });
  }
  if (head.wal_chunks.length > 0 && (scan.status !== "ok" || scan.committedBytes !== cursor)) {
    throw createCapcliError({
      code: DiagCode.E_MIRROR_IO,
      remedy: `mirror wal chain ${scan.status}, committed ${scan.committedBytes} of ${cursor}`,
      culprit: "engine",
    });
  }
  return assembled.subarray(0, scan.committedBytes);
}
export async function claimMirrorOnBoot(cfg: MirrorConfig, db: string, id: string, now: number, s3: S3Deps): Promise<MirrorLease> {
  const headObj = await s3GetObject(buildMirrorHeadKeyCore(cfg.uri), {}, s3);
  if (headObj === null) throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "mirror head.json not found", culprit: "engine" });
  if (headObj.etag === null || headObj.etag.length === 0)
    throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "mirror head GET missing etag", culprit: "engine" });
  const head = decodeMirrorHeadExtCore(headObj.bytes);
  assertMirrorHeadBaseKeyCore(head, cfg.uri);
  const baseObj = await s3GetObject(buildMirrorBaseKeyCore(cfg.uri, head.gen), {}, s3);
  if (baseObj === null)
    throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: `mirror base object gen ${head.gen} not found`, culprit: "engine" });
  const walBytes = await assembleClaimWal(cfg, head, s3);
  const tmpPath = `${db}.claim-${newTraceId()}.tmp`;
  try {
    writeAtomicBytes(tmpPath, zstdDecompressBytesCapped(baseObj.bytes, 2_147_483_647), { mode: 0o600 });
    writeWalFile(tmpPath, walBytes);
    openEngineStore(tmpPath, { kind: "bootstrap" }).close();
    verifyDbFile(tmpPath);
    assertMirrorIdentityCore(readDbInstanceId(tmpPath), id);
    const locks = acquireDbReplacementLocks(db, tmpPath);
    try {
      const acquired = await refreshMirrorHeartbeat(
        cfg,
        { head: { ...head, epoch: head.epoch + 1, holder_id: id }, etag: headObj.etag },
        now,
        s3,
      );
      unlinkStaleWalSidecars(db);
      renameDbFile(tmpPath, db);
      if (fileExists(`${tmpPath}-wal`)) renameDbFile(`${tmpPath}-wal`, `${db}-wal`);
      unlinkStaleWalSidecars(tmpPath);
      return await flushMirrorCheckpoint(cfg, db, acquired, now, s3);
    } finally {
      locks.release();
    }
  } catch (err) {
    unlinkFile(tmpPath);
    unlinkStaleWalSidecars(tmpPath);
    throw err;
  }
}

export async function pushRestoredMirrorSnapshot(cfg: MirrorConfig, db: string, id: string, now: number, s3: S3Deps): Promise<MirrorLease> {
  const headObj = await s3GetObject(buildMirrorHeadKeyCore(cfg.uri), {}, s3);
  const prevHead = headObj !== null ? decodeMirrorHeadExtCore(headObj.bytes) : null;
  if (prevHead !== null) assertMirrorHeadBaseKeyCore(prevHead, cfg.uri);
  const nextGen = (prevHead?.gen ?? 0) + 1;
  const baseUrl = buildMirrorBaseKeyCore(cfg.uri, nextGen);
  await putImmutableObject(baseUrl, vacuumSnapshotBytes(db), s3);
  const baseHead: MirrorHead = {
    epoch: (prevHead?.epoch ?? 0) + 1,
    holder_id: id,
    gen: nextGen,
    wal_bytes: 0,
    base_key: baseUrl,
    heartbeat_ts: now,
  };
  const nextHead = freshMirrorHeadCore(baseHead);
  const cond =
    headObj?.etag !== undefined && headObj.etag !== null && headObj.etag.length > 0
      ? buildMirrorIfMatchHeadersCore(headObj.etag)
      : buildMirrorIfNoneMatchHeadersCore();
  const etag = await s3PutObject(buildMirrorHeadKeyCore(cfg.uri), cond, encodeMirrorHeadCore(nextHead), s3);
  if (etag === null || etag.length === 0)
    throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "restored mirror head PUT missing etag", culprit: "engine" });
  return { head: nextHead, etag };
}

export async function verifyMirrorHeadFreshness(store: EngineStore, mirror: MirrorBinding, nowMs: number): Promise<MirrorLease> {
  const headObj = await s3GetObject(buildMirrorHeadKeyCore(mirror.config.uri), {}, mirror.s3);
  if (headObj === null) {
    store.caches.markMirrorFenced();
    throw createCapcliError({
      code: DiagCode.E_MIRROR_FENCED,
      remedy: "mirror head.json missing; this holder is fenced, restart to re-claim before writing",
      culprit: "engine",
    });
  }
  if (headObj.etag === null || headObj.etag.length === 0) {
    store.caches.markMirrorFenced();
    throw createCapcliError({
      code: DiagCode.E_MIRROR_FENCED,
      remedy: "mirror head GET missing etag; this holder is fenced, restart to re-claim before writing",
      culprit: "engine",
    });
  }
  const head = decodeMirrorHeadExtCore(headObj.bytes);
  const leaseHead = normalizeMirrorHeadCore(mirror.lease.head);
  if (head.epoch !== leaseHead.epoch || head.holder_id !== leaseHead.holder_id) {
    store.caches.markMirrorFenced();
    throw createCapcliError({
      code: DiagCode.E_MIRROR_FENCED,
      remedy: `mirror head epoch/holder ${head.epoch}/${head.holder_id} != lease ${leaseHead.epoch}/${leaseHead.holder_id}; this holder is fenced, restart to re-claim before writing`,
      culprit: "engine",
    });
  }
  try {
    const bumped = await refreshMirrorHeartbeat(mirror.config, { head, etag: headObj.etag }, nowMs, mirror.s3);
    mirror.onLease?.(bumped);
    return bumped;
  } catch (err) {
    latchMirrorFenceOnError(store, err);
    throw err;
  }
}

async function withMirrorFenceLatch<T>(store: EngineStore, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    latchMirrorFenceOnError(store, err);
    throw err;
  }
}

const requireMirrorBinding = (store: EngineStore, mirror: MirrorBinding | undefined, remedy: string): MirrorBinding | undefined => {
  if (!mirrorSyncEnabledForStore(store)) return undefined;
  if (mirror === undefined) {
    store.caches.markMirrorFenced();
    throw createCapcliError({ code: DiagCode.E_MIRROR_FENCED, remedy, culprit: "engine" });
  }
  return mirror;
};

export async function assertMirrorFreshForWrite(
  store: EngineStore,
  mirror: MirrorBinding | undefined,
  nowMs: number,
): Promise<MirrorLease | undefined> {
  const binding = requireMirrorBinding(
    store,
    mirror,
    "mirror_sync is on but no mirror binding was supplied; head freshness is unverifiable, refusing to write",
  );
  if (binding === undefined) return undefined;
  const lease = await withMirrorFenceLatch(store, () => verifyMirrorHeadFreshness(store, binding, nowMs));
  armMirrorWriteLease(store, lease);
  return lease;
}

export async function shipMirrorForWrite(
  store: EngineStore,
  mirror: MirrorBinding | undefined,
  now: number,
  lease?: MirrorLease,
): Promise<MirrorLease | undefined> {
  const binding = requireMirrorBinding(
    store,
    mirror,
    "mirror_sync is on but no mirror binding was supplied; write cannot ship before ack, refusing to ack",
  );
  if (binding === undefined) return undefined;
  const before = lease ?? binding.lease;
  try {
    const shipped = await withMirrorFenceLatch(store, async () => {
      const walShipped = await shipWalChunks(binding.config, store.dbPath, before, now, binding.s3);
      return walShipped === before ? flushMirrorCheckpoint(binding.config, store.dbPath, before, now, binding.s3) : walShipped;
    });
    binding.onLease?.(shipped);
    return shipped;
  } finally {
    disarmMirrorWriteLease(store);
  }
}
