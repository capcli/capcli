import type { MirrorConfig, MirrorHead } from "./driver.types";
import {
  buildMirrorBaseKeyCore,
  buildMirrorHeadKeyCore,
  buildMirrorWalChunkKeyCore,
  decodeMirrorHeadCore,
  signS3RequestCore,
} from "./mirror.core";
import { compressFileZstAdapter, decompressToFileZstAdapter, s3GetObjectAdapter, s3PutObjectAdapter } from "./s3.adapter";

export async function initMirrorSeed(config: MirrorConfig, dbPath: string, instanceId: string): Promise<MirrorHead> {
  const baseKey = buildMirrorBaseKeyCore(config.uri, 0);
  await s3PutObjectAdapter(baseKey, signS3RequestCore("PUT", baseKey, {}, ""), compressFileZstAdapter(dbPath));
  const headKey = buildMirrorHeadKeyCore(config.uri);
  const headBytes = await s3GetObjectAdapter(headKey, signS3RequestCore("GET", headKey, {}, ""));
  return headBytes !== null
    ? decodeMirrorHeadCore(headBytes)
    : { epoch: 1, holder_id: instanceId, gen: 0, wal_bytes: 0, base_key: baseKey, heartbeat_ts: 0 };
}

export async function claimMirrorOnBoot(config: MirrorConfig, dbPath: string, _instanceId: string): Promise<MirrorHead> {
  const headUrl = buildMirrorHeadKeyCore(config.uri);
  const headBytes = await s3GetObjectAdapter(headUrl, signS3RequestCore("GET", headUrl, {}, ""));
  const head = decodeMirrorHeadCore(headBytes ?? new Uint8Array());
  const baseUrl = buildMirrorBaseKeyCore(config.uri, head.gen);
  const baseZst = await s3GetObjectAdapter(baseUrl, signS3RequestCore("GET", baseUrl, {}, ""));
  if (baseZst !== null) decompressToFileZstAdapter(baseZst, dbPath);
  return head;
}

export async function shipWalChunks(config: MirrorConfig, dbPath: string, head: MirrorHead): Promise<MirrorHead> {
  const chunkUrl = buildMirrorWalChunkKeyCore(config.uri, head.gen, head.wal_bytes);
  await s3PutObjectAdapter(chunkUrl, signS3RequestCore("PUT", chunkUrl, {}, ""), compressFileZstAdapter(dbPath));
  return head;
}

export async function flushMirrorCheckpoint(config: MirrorConfig, dbPath: string, head: MirrorHead): Promise<MirrorHead> {
  const baseUrl = buildMirrorBaseKeyCore(config.uri, head.gen + 1);
  await s3PutObjectAdapter(baseUrl, signS3RequestCore("PUT", baseUrl, {}, ""), compressFileZstAdapter(dbPath));
  return { ...head, gen: head.gen + 1 };
}

export async function refreshMirrorHeartbeat(config: MirrorConfig, head: MirrorHead): Promise<MirrorHead> {
  const headUrl = buildMirrorHeadKeyCore(config.uri);
  await s3PutObjectAdapter(headUrl, signS3RequestCore("PUT", headUrl, {}, ""), new Uint8Array());
  return head;
}
