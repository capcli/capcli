import type { MirrorConfig, MirrorHead } from "./driver.types";
import {
  buildMirrorBaseKeyCore,
  buildMirrorHeadKeyCore,
  buildMirrorWalChunkKeyCore,
  claimMirrorOnBootCore,
  flushMirrorCheckpointCore,
  signS3RequestCore,
} from "./mirror.core";

export async function claimMirrorOnBoot(config: MirrorConfig, dbPath: string, instanceId: string): Promise<MirrorHead> {
  buildMirrorBaseKeyCore(config.uri, 0);
  buildMirrorWalChunkKeyCore(config.uri, 0, 0);
  signS3RequestCore("GET", buildMirrorHeadKeyCore(config.uri), {}, instanceId);
  return claimMirrorOnBootCore(config, dbPath, instanceId);
}

export async function flushMirrorCheckpoint(config: MirrorConfig, dbPath: string, head: MirrorHead): Promise<MirrorHead> {
  signS3RequestCore("PUT", buildMirrorHeadKeyCore(config.uri), {}, String(head.gen));
  return flushMirrorCheckpointCore(config, dbPath, head);
}
