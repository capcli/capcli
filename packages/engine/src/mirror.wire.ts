import { UnimplementedError } from "@capcli/protocol";
import type { MirrorConfig, MirrorHead } from "./driver.types";
import { buildMirrorBaseKeyCore, buildMirrorHeadKeyCore, buildMirrorWalChunkKeyCore, signS3RequestCore } from "./mirror.core";

export function initMirrorSeed(config: MirrorConfig, _dbPath: string, _instanceId: string): Promise<MirrorHead> {
  signS3RequestCore("PUT", buildMirrorBaseKeyCore(config.uri, 0), {}, "");
  return Promise.reject(new UnimplementedError("mirror.initSeed"));
}

export function claimMirrorOnBoot(config: MirrorConfig, _dbPath: string, _instanceId: string): Promise<MirrorHead> {
  buildMirrorBaseKeyCore(config.uri, 0);
  buildMirrorWalChunkKeyCore(config.uri, 0, 0);
  signS3RequestCore("GET", buildMirrorHeadKeyCore(config.uri), {}, "");
  return Promise.reject(new UnimplementedError("mirror.claimOnBoot"));
}

export function shipWalChunks(config: MirrorConfig, _dbPath: string, head: MirrorHead): Promise<MirrorHead> {
  signS3RequestCore("PUT", buildMirrorWalChunkKeyCore(config.uri, head.gen, 0), {}, "");
  return Promise.reject(new UnimplementedError("mirror.shipWalChunks"));
}

export function flushMirrorCheckpoint(config: MirrorConfig, _dbPath: string, _head: MirrorHead): Promise<MirrorHead> {
  signS3RequestCore("PUT", buildMirrorHeadKeyCore(config.uri), {}, "");
  return Promise.reject(new UnimplementedError("mirror.flushCheckpoint"));
}

export function refreshMirrorHeartbeat(config: MirrorConfig, _head: MirrorHead): Promise<MirrorHead> {
  signS3RequestCore("PUT", buildMirrorHeadKeyCore(config.uri), {}, "");
  return Promise.reject(new UnimplementedError("mirror.refreshHeartbeat"));
}
