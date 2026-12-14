import { type MirrorConfig, type MirrorHead, createCapcliError } from "@capcli/protocol";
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
): Promise<MirrorHead> {
  const baseKey = buildMirrorBaseKeyCore(config.uri, 0);
  const baseBytes = compressFileZstAdapter(dbPath);
  await s3PutObjectAdapter(baseKey, signS3RequestCore("PUT", baseKey, {}, sha256BytesAdapter(baseBytes)), baseBytes);
  const headKey = buildMirrorHeadKeyCore(config.uri);
  const head: MirrorHead = { epoch: 1, holder_id: instanceId, gen: 0, wal_bytes: 0, base_key: baseKey, heartbeat_ts: nowMs };
  const headBytes = encodeMirrorHeadCore(head);
  await s3PutObjectAdapter(
    headKey,
    signS3RequestCore("PUT", headKey, buildMirrorIfNoneMatchHeadersCore(), sha256BytesAdapter(headBytes)),
    headBytes,
  );
  return head;
}

export async function claimMirrorOnBoot(
  config: MirrorConfig,
  dbPath: string,
  instanceId: string,
  nowMs: number = nowMsAdapter(),
): Promise<MirrorHead> {
  const headUrl = buildMirrorHeadKeyCore(config.uri);
  const headObj = await s3GetObjectAdapter(headUrl, signS3RequestCore("GET", headUrl, {}, ""));
  if (headObj === null) throw createCapcliError("E_MIRROR_IO", "mirror head.json not found", "engine");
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
  const claimed: MirrorHead = { ...head, epoch: head.epoch + 1, holder_id: instanceId, etag: headObj.etag ?? "" };
  return flushMirrorCheckpoint(config, dbPath, claimed, nowMs);
}

export async function shipWalChunks(
  config: MirrorConfig,
  dbPath: string,
  head: MirrorHead,
  nowMs: number = nowMsAdapter(),
): Promise<MirrorHead> {
  const chunkUrl = buildMirrorWalChunkKeyCore(config.uri, head.gen, head.wal_bytes);
  const delta = readWalDeltaAdapter(dbPath, head.wal_bytes);
  if (delta.byteLength === 0) return head;
  await s3PutObjectAdapter(chunkUrl, signS3RequestCore("PUT", chunkUrl, {}, sha256BytesAdapter(delta)), delta);
  return refreshMirrorHeartbeat(config, { ...head, wal_bytes: head.wal_bytes + delta.byteLength }, nowMs);
}

export async function flushMirrorCheckpoint(
  config: MirrorConfig,
  dbPath: string,
  head: MirrorHead,
  nowMs: number = nowMsAdapter(),
): Promise<MirrorHead> {
  checkpointSqliteTruncateAdapter(dbPath);
  const baseUrl = buildMirrorBaseKeyCore(config.uri, head.gen + 1);
  const baseBytes = compressFileZstAdapter(dbPath);
  await s3PutObjectAdapter(baseUrl, signS3RequestCore("PUT", baseUrl, {}, sha256BytesAdapter(baseBytes)), baseBytes);
  return refreshMirrorHeartbeat(config, { ...head, gen: head.gen + 1, wal_bytes: 0, base_key: baseUrl }, nowMs);
}

export async function refreshMirrorHeartbeat(config: MirrorConfig, head: MirrorHead, nowMs: number = nowMsAdapter()): Promise<MirrorHead> {
  const headUrl = buildMirrorHeadKeyCore(config.uri);
  const nextHead: MirrorHead = { ...head, heartbeat_ts: nowMs };
  const body = encodeMirrorHeadCore(nextHead);
  const cond = head.etag !== undefined && head.etag.length > 0 ? buildMirrorIfMatchHeadersCore(head.etag) : {};
  await s3PutObjectAdapter(headUrl, signS3RequestCore("PUT", headUrl, cond, sha256BytesAdapter(body)), body);
  return nextHead;
}
