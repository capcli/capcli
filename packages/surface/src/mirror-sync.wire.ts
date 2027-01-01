import {
  type EngineStore,
  type MirrorBinding,
  flushMirrorCheckpoint,
  readInstanceConfig,
  shipMirrorForWrite,
  shipWalChunks,
} from "@capcli/engine";
import { type CapcliVerb, type MirrorLease, type VerbResult, assertMirrorUri } from "@capcli/protocol";
import { nowMs, readEnvVar, readOptionalTextFile } from "@capcli/runtime";
import type { MirrorController } from "./mirror-controller.wire.js";

import type { Semaphore } from "@capcli/protocol";
import { resolveMirrorUriCore } from "./surface-policy.core.js";

export async function shipMirrorWriteVerbResult(input: {
  readonly store: EngineStore;
  readonly mirror: MirrorBinding | undefined;
  readonly lease: MirrorLease | undefined;
  readonly verb: CapcliVerb;
  readonly data: VerbResult["data"];
  readonly nextCommand: string;
}): Promise<VerbResult> {
  await shipMirrorForWrite(input.store, input.mirror, nowMs(), input.lease);
  return { ok: true, verb: input.verb, stateModified: true, data: input.data, nextCommand: input.nextCommand };
}

export function resolveWorkspaceMirror(workspaceDir: string, explicitMirror?: string): string | undefined {
  const chosen = resolveMirrorUriCore(explicitMirror, readEnvVar("CAPCLI_MIRROR"), readOptionalTextFile(`${workspaceDir}/.capcli-root`));
  return chosen === undefined ? undefined : assertMirrorUri(chosen);
}
export async function syncMirrorOnCommit(
  store: EngineStore,
  mirrorUri: string | undefined,
  mirror: MirrorController,
  withMirrorLock: Semaphore["run"],
  force = false,
): Promise<void> {
  if (mirrorUri !== undefined && mirror.lease() !== undefined && (force || readInstanceConfig(store).mirror_sync)) {
    await withMirrorLock(async () => {
      const lease = mirror.lease();
      if (lease !== undefined) mirror.setLease(await shipWalChunks({ uri: mirrorUri }, store.dbPath, lease, nowMs(), mirror.s3Deps()));
    });
  }
}

export async function flushMirrorOnStop(
  activeStore: EngineStore,
  mirrorUri: string | undefined,
  mirror: MirrorController,
  withMirrorLock: Semaphore["run"],
): Promise<void> {
  await withMirrorLock(async () => {
    const lease = mirror.lease();
    if (mirrorUri !== undefined && lease !== undefined && !mirror.hasFatalFailure()) {
      mirror.setLease(await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.dbPath, lease, nowMs(), mirror.s3Deps()));
    }
  });
}
