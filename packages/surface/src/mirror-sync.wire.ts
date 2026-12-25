import { flushMirrorCheckpoint, readInstanceConfig, shipWalChunks } from "@capcli/engine";
import { assertMirrorUri } from "@capcli/protocol";
import { nowMs, readEnvVar, readOptionalTextFile } from "@capcli/runtime";
import type { MirrorController } from "./mirror-controller.wire.js";
import type { SurfaceStore } from "./store.wire.js";
import { resolveMirrorUriCore } from "./surface-policy.core.js";
import type { MirrorLock } from "./surface.types.js";

export function resolveWorkspaceMirror(workspaceDir: string, explicitMirror?: string): string | undefined {
  const chosen = resolveMirrorUriCore(explicitMirror, readEnvVar("CAPCLI_MIRROR"), readOptionalTextFile(`${workspaceDir}/.capcli-root`));
  return chosen === undefined ? undefined : assertMirrorUri(chosen);
}
export const createMirrorLock = (): MirrorLock => {
  const holder = { chain: Promise.resolve() };
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = holder.chain.then(fn, fn);
    Object.assign(holder, {
      chain: next.then(
        () => undefined,
        () => undefined,
      ),
    });
    return next;
  };
};

export async function syncMirrorOnCommit(
  store: SurfaceStore,
  mirrorUri: string | undefined,
  mirror: MirrorController,
  withMirrorLock: MirrorLock,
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
  activeStore: SurfaceStore,
  mirrorUri: string | undefined,
  mirror: MirrorController,
  withMirrorLock: MirrorLock,
): Promise<void> {
  await withMirrorLock(async () => {
    const lease = mirror.lease();
    if (mirrorUri !== undefined && lease !== undefined && !mirror.hasFatalFailure()) {
      mirror.setLease(await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.dbPath, lease, nowMs(), mirror.s3Deps()));
    }
  });
}
