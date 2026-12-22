import { CapcliDomainError, type MirrorConfig, type MirrorHead, type MirrorLease, createCapcliError } from "@capcli/protocol";
import { compressBytesZstAdapter, decompressZstAdapter } from "./bundle-archive.adapter.js";
import { readFileBytesAdapter, writeFileAtomicAdapter } from "./fs-safe.adapter.js";
import {
  assertMirrorIdentityCore,
  buildMirrorBaseKeyCore,
  buildMirrorHeadKeyCore,
  buildMirrorIfMatchHeadersCore,
  buildMirrorIfNoneMatchHeadersCore,
  buildMirrorWalChunkKeyCore,
  buildMirrorWalPrefixCore,
  decodeMirrorHeadCore,
  encodeMirrorHeadCore,
} from "./mirror.core.js";
import { nowMsAdapter } from "./runtime.adapter.js";
import { s3DeleteObject, s3GetObject, s3ListKeys, s3PutObject } from "./s3.wire.js";
import { checkpointSqliteTruncate, readDbInstanceId, unlinkStaleWalSidecars } from "./sqlite-backup.wire.js";
import { applyWalChunkAdapter, readWalDeltaAdapter } from "./wal-file.adapter.js";

const MAX_DB_SNAPSHOT_BYTES = 2 ** 31;

export async function initMirrorSeed(
  config: MirrorConfig,
  dbPath: string,
  instanceId: string,
  nowMs: number = nowMsAdapter(),
): Promise<MirrorLease> {
  const baseKey = buildMirrorBaseKeyCore(config.uri, 0);
  const baseBytes = compressBytesZstAdapter(readFileBytesAdapter(dbPath, MAX_DB_SNAPSHOT_BYTES));
  const etag = await s3PutObject(baseKey, {}, baseBytes);
  if (etag === null || etag.length === 0) throw createCapcliError("E_MIRROR_IO", "mirror base PUT missing etag", "engine");
  const headKey = buildMirrorHeadKeyCore(config.uri);
  const head: MirrorHead = { epoch: 1, holder_id: instanceId, gen: 0, wal_bytes: 0, base_key: baseKey, heartbeat_ts: nowMs };
  const headBytes = encodeMirrorHeadCore(head);
  const headEtag = await s3PutObject(headKey, buildMirrorIfNoneMatchHeadersCore(), headBytes);
  if (headEtag === null || headEtag.length === 0) throw createCapcliError("E_MIRROR_IO", "mirror head PUT missing etag", "engine");
  return { head, etag: headEtag };
}

export async function claimMirrorOnBoot(
  config: MirrorConfig,
  dbPath: string,
  instanceId: string,
  nowMs: number = nowMsAdapter(),
): Promise<MirrorLease> {
  const headUrl = buildMirrorHeadKeyCore(config.uri);
  const headObj = await s3GetObject(headUrl);
  if (headObj === null) throw createCapcliError("E_MIRROR_IO", "mirror head.json not found", "engine");
  if (headObj.etag === null || headObj.etag.length === 0) throw createCapcliError("E_MIRROR_IO", "mirror head GET missing etag", "engine");
  const head = decodeMirrorHeadCore(headObj.bytes);
  const baseUrl = buildMirrorBaseKeyCore(config.uri, head.gen);
  const baseObj = await s3GetObject(baseUrl);
  if (baseObj === null) throw createCapcliError("E_MIRROR_IO", `mirror base object ${baseUrl} not found`, "engine");
  unlinkStaleWalSidecars(dbPath);
  writeFileAtomicAdapter(dbPath, decompressZstAdapter(baseObj.bytes));
  assertMirrorIdentityCore(readDbInstanceId(dbPath), instanceId);
  const walPrefix = buildMirrorWalPrefixCore(config.uri, head.gen);
  const chunkKeys = await s3ListKeys(walPrefix);
  for (const chunkUrl of chunkKeys) {
    const walObj = await s3GetObject(chunkUrl);
    if (walObj !== null) applyWalChunkAdapter(dbPath, decompressZstAdapter(walObj.bytes));
  }
  const acquired = await refreshMirrorHeartbeat(
    config,
    {
      head: { ...head, epoch: head.epoch + 1, holder_id: instanceId },
      etag: headObj.etag,
    },
    nowMs,
  );
  return flushMirrorCheckpoint(config, dbPath, acquired, nowMs);
}

export async function shipWalChunks(
  config: MirrorConfig,
  dbPath: string,
  lease: MirrorLease,
  nowMs: number = nowMsAdapter(),
): Promise<MirrorLease> {
  const delta = readWalDeltaAdapter(dbPath, lease.head.wal_bytes);
  if (delta.byteLength === 0) return lease;
  const chunkUrl = buildMirrorWalChunkKeyCore(config.uri, lease.head.gen, lease.head.wal_bytes);
  const compressed = compressBytesZstAdapter(delta);
  const etag = await s3PutObject(chunkUrl, {}, compressed);
  if (etag === null || etag.length === 0) throw createCapcliError("E_MIRROR_IO", "wal chunk PUT missing etag", "engine");
  return refreshMirrorHeartbeat(config, { ...lease, head: { ...lease.head, wal_bytes: lease.head.wal_bytes + delta.byteLength } }, nowMs);
}

export async function flushMirrorCheckpoint(
  config: MirrorConfig,
  dbPath: string,
  lease: MirrorLease,
  nowMs: number = nowMsAdapter(),
): Promise<MirrorLease> {
  checkpointSqliteTruncate(dbPath);
  const baseUrl = buildMirrorBaseKeyCore(config.uri, lease.head.gen + 1);
  const baseBytes = compressBytesZstAdapter(readFileBytesAdapter(dbPath, MAX_DB_SNAPSHOT_BYTES));
  await s3PutObject(baseUrl, {}, baseBytes);
  try {
    return await refreshMirrorHeartbeat(
      config,
      { ...lease, head: { ...lease.head, gen: lease.head.gen + 1, wal_bytes: 0, base_key: baseUrl } },
      nowMs,
    );
  } catch (err) {
    if (err instanceof CapcliDomainError && err.diagnostic.code === "E_MIRROR_FENCED") {
      await s3DeleteObject(baseUrl);
    }
    throw err;
  }
}

export async function refreshMirrorHeartbeat(
  config: MirrorConfig,
  lease: MirrorLease,
  nowMs: number = nowMsAdapter(),
): Promise<MirrorLease> {
  if (lease.etag.length === 0) throw createCapcliError("E_MIRROR_FENCED", "mirror lease missing etag", "engine");
  const headUrl = buildMirrorHeadKeyCore(config.uri);
  const nextHead: MirrorHead = { ...lease.head, heartbeat_ts: nowMs };
  const body = encodeMirrorHeadCore(nextHead);
  const cond = buildMirrorIfMatchHeadersCore(lease.etag);
  const nextEtag = await s3PutObject(headUrl, cond, body);
  if (nextEtag === null || nextEtag.length === 0) {
    throw createCapcliError("E_MIRROR_FENCED", "mirror heartbeat PUT missing etag", "engine");
  }
  return { head: nextHead, etag: nextEtag };
}

export async function pushRestoredMirrorSnapshot(
  config: MirrorConfig,
  dbPath: string,
  instanceId: string,
  nowMs: number = nowMsAdapter(),
): Promise<MirrorLease> {
  const headUrl = buildMirrorHeadKeyCore(config.uri);
  const headObj = await s3GetObject(headUrl);
  const prevHead = headObj !== null ? decodeMirrorHeadCore(headObj.bytes) : null;
  const nextGen = (prevHead?.gen ?? 0) + 1;
  const baseUrl = buildMirrorBaseKeyCore(config.uri, nextGen);
  const baseBytes = compressBytesZstAdapter(readFileBytesAdapter(dbPath, MAX_DB_SNAPSHOT_BYTES));
  const baseEtag = await s3PutObject(baseUrl, {}, baseBytes);
  if (baseEtag === null || baseEtag.length === 0) throw createCapcliError("E_MIRROR_IO", "restored base PUT missing etag", "engine");
  const nextHead: MirrorHead = {
    epoch: (prevHead?.epoch ?? 0) + 1,
    holder_id: instanceId,
    gen: nextGen,
    wal_bytes: 0,
    base_key: baseUrl,
    heartbeat_ts: nowMs,
  };
  const body = encodeMirrorHeadCore(nextHead);
  const cond =
    headObj?.etag !== undefined && headObj.etag !== null && headObj.etag.length > 0
      ? buildMirrorIfMatchHeadersCore(headObj.etag)
      : buildMirrorIfNoneMatchHeadersCore();
  const etag = await s3PutObject(headUrl, cond, body);
  if (etag === null || etag.length === 0) throw createCapcliError("E_MIRROR_IO", "restored mirror head PUT missing etag", "engine");
  return { head: nextHead, etag };
}
