import { type MirrorConfig, type MirrorHead, type MirrorLease, createCapcliError } from "@capcli/protocol";
import {
  applyWalChunkAdapter,
  compressFileZstAdapter,
  decompressToFileZstAdapter,
  nowMsAdapter,
  readWalDeltaAdapter,
  sha256BytesAdapter,
} from "./fs-vault.adapter";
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
  signS3RequestCore,
} from "./mirror.core";
import { s3GetObjectAdapter, s3ListKeysAdapter, s3PutObjectAdapter } from "./s3.adapter";
import { checkpointSqliteTruncateAdapter, readDbInstanceIdAdapter } from "./sqlite-store.adapter";

export async function initMirrorSeed(
  config: MirrorConfig,
  dbPath: string,
  instanceId: string,
  nowMs: number = nowMsAdapter(),
): Promise<MirrorLease> {
  const baseKey = buildMirrorBaseKeyCore(config.uri, 0);
  const baseBytes = compressFileZstAdapter(dbPath);
  await s3PutObjectAdapter(baseKey, signS3RequestCore("PUT", baseKey, {}, sha256BytesAdapter(baseBytes)), baseBytes);
  const headKey = buildMirrorHeadKeyCore(config.uri);
  const head: MirrorHead = { epoch: 1, holder_id: instanceId, gen: 0, wal_bytes: 0, base_key: baseKey, heartbeat_ts: nowMs };
  const headBytes = encodeMirrorHeadCore(head);
  const etag = await s3PutObjectAdapter(
    headKey,
    signS3RequestCore("PUT", headKey, buildMirrorIfNoneMatchHeadersCore(), sha256BytesAdapter(headBytes)),
    headBytes,
  );
  if (!etag) throw createCapcliError("E_MIRROR_IO", "mirror head PUT missing etag", "engine");
  return { head, etag: etag ?? "" };
}

export async function claimMirrorOnBoot(
  config: MirrorConfig,
  dbPath: string,
  instanceId: string,
  nowMs: number = nowMsAdapter(),
): Promise<MirrorLease> {
  const headUrl = buildMirrorHeadKeyCore(config.uri);
  const headObj = await s3GetObjectAdapter(headUrl, signS3RequestCore("GET", headUrl, {}, ""));
  if (headObj === null) throw createCapcliError("E_MIRROR_IO", "mirror head.json not found", "engine");
  if (!headObj.etag) throw createCapcliError("E_MIRROR_IO", "mirror head GET missing etag", "engine");
  const head = decodeMirrorHeadCore(headObj.bytes);
  const baseUrl = buildMirrorBaseKeyCore(config.uri, head.gen);
  const baseZst = await s3GetObjectAdapter(baseUrl, signS3RequestCore("GET", baseUrl, {}, ""));
  if (baseZst !== null) decompressToFileZstAdapter(baseZst.bytes, dbPath);
  assertMirrorIdentityCore(readDbInstanceIdAdapter(dbPath), instanceId);
  const walPrefix = buildMirrorWalPrefixCore(config.uri, head.gen);
  const chunkKeys = await s3ListKeysAdapter(walPrefix, signS3RequestCore("GET", walPrefix, {}, ""));
  for (const chunkUrl of chunkKeys) {
    const walObj = await s3GetObjectAdapter(chunkUrl, signS3RequestCore("GET", chunkUrl, {}, ""));
    if (walObj !== null) applyWalChunkAdapter(dbPath, walObj.bytes);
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
  const chunkUrl = buildMirrorWalChunkKeyCore(config.uri, lease.head.gen, lease.head.wal_bytes);
  const delta = readWalDeltaAdapter(dbPath, lease.head.wal_bytes);
  if (delta.byteLength === 0) return lease;
  await s3PutObjectAdapter(chunkUrl, signS3RequestCore("PUT", chunkUrl, {}, sha256BytesAdapter(delta)), delta);
  return refreshMirrorHeartbeat(config, { ...lease, head: { ...lease.head, wal_bytes: lease.head.wal_bytes + delta.byteLength } }, nowMs);
}

export async function flushMirrorCheckpoint(
  config: MirrorConfig,
  dbPath: string,
  lease: MirrorLease,
  nowMs: number = nowMsAdapter(),
): Promise<MirrorLease> {
  checkpointSqliteTruncateAdapter(dbPath);
  const baseUrl = buildMirrorBaseKeyCore(config.uri, lease.head.gen + 1);
  const baseBytes = compressFileZstAdapter(dbPath);
  await s3PutObjectAdapter(baseUrl, signS3RequestCore("PUT", baseUrl, {}, sha256BytesAdapter(baseBytes)), baseBytes);
  return refreshMirrorHeartbeat(
    config,
    { ...lease, head: { ...lease.head, gen: lease.head.gen + 1, wal_bytes: 0, base_key: baseUrl } },
    nowMs,
  );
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
  const nextEtag = await s3PutObjectAdapter(headUrl, signS3RequestCore("PUT", headUrl, cond, sha256BytesAdapter(body)), body);
  return { head: nextHead, etag: nextEtag ?? lease.etag };
}

export async function pushRestoredMirrorSnapshot(
  config: MirrorConfig,
  dbPath: string,
  instanceId: string,
  nowMs: number = nowMsAdapter(),
): Promise<MirrorLease> {
  const headUrl = buildMirrorHeadKeyCore(config.uri);
  const headObj = await s3GetObjectAdapter(headUrl, signS3RequestCore("GET", headUrl, {}, ""));
  const prevHead = headObj !== null ? decodeMirrorHeadCore(headObj.bytes) : null;
  const nextGen = (prevHead?.gen ?? 0) + 1;
  const baseUrl = buildMirrorBaseKeyCore(config.uri, nextGen);
  const baseBytes = compressFileZstAdapter(dbPath);
  await s3PutObjectAdapter(baseUrl, signS3RequestCore("PUT", baseUrl, {}, sha256BytesAdapter(baseBytes)), baseBytes);
  const nextHead: MirrorHead = {
    epoch: (prevHead?.epoch ?? 0) + 1,
    holder_id: instanceId,
    gen: nextGen,
    wal_bytes: 0,
    base_key: baseUrl,
    heartbeat_ts: nowMs,
  };
  const body = encodeMirrorHeadCore(nextHead);
  const cond = headObj?.etag ? buildMirrorIfMatchHeadersCore(headObj.etag) : buildMirrorIfNoneMatchHeadersCore();
  const etag = await s3PutObjectAdapter(headUrl, signS3RequestCore("PUT", headUrl, cond, sha256BytesAdapter(body)), body);
  return { head: nextHead, etag: etag ?? "" };
}
