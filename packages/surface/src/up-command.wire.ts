import { assertEnvMatch } from "@capcli/engine";
import type { UpCommandOptions, VerbResult } from "@capcli/protocol";
import { type OutputFormat, pickJsonField, utf8Bytes } from "@capcli/protocol";
import { registerShutdownHook, writeConfinedClientFile } from "@capcli/runtime";
import { runUpDaemon } from "./daemon-boot.wire.js";
import { handleDaemonControlVerb } from "./daemon-control.wire.js";
import { resolveWorkspaceMirror } from "./mirror-sync.wire.js";
import { resolveDaemonBindSocket, trustedUidFromPeer } from "./rpc-server.wire.js";
import { openExistingSurfaceStore } from "./store.wire.js";
import type { SurfaceContext, UpBindPlan, UpCommandEmit } from "./surface.types.js";
import { openSyncCacheDb } from "./sync-cache.wire.js";
import { buildSyncDbConfig } from "./sync-options.core.js";
import type { SyncDbHandle } from "./transport.types.js";
import { buildTransportDeps, invokeCapcliTransportWithFiles } from "./transport.wire.js";

export async function runUpCommand(
  ctx: SurfaceContext,
  opts: UpCommandOptions,
  format: OutputFormat | undefined,
  bind: UpBindPlan,
  emit: UpCommandEmit,
): Promise<VerbResult> {
  const { webhookAddr, rpcAddr, tls, allowPlaintextNonLoopback } = bind;
  const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
  const store = openExistingSurfaceStore({ ...ctx, mustExist: true, requestedEnv: opts.env });
  let syncDbHandle: SyncDbHandle | undefined;
  let detach: (() => void) | undefined;
  const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
  try {
    syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
    const handle = syncDbHandle;
    const env = assertEnvMatch(store, opts.env);
    const rpcEndpoint = resolveDaemonBindSocket(ctx.stateDir, rpcAddr);
    const daemonCtx: SurfaceContext = { ...ctx, mode: "remote", endpoint: rpcEndpoint, hostUid: undefined };
    const d = await runUpDaemon(
      store,
      {
        env,
        workspaceDir: ctx.workspaceDir,
        stateDir: ctx.stateDir,
        mirrorUri,
        webhookAddr,
        rpcAddr,
        recovery: opts.recovery,
        tls,
        allowPlaintextNonLoopback,
        ...(ctx.selfExe !== undefined ? { selfExe: ctx.selfExe } : {}),
      },
      (input, archive, activeStore, supervisor, mirror, peerUid) =>
        invokeCapcliTransportWithFiles(
          buildTransportDeps({
            store: activeStore ?? store,
            syncDbHandle: handle,
            ctx: { ...daemonCtx, hostUid: trustedUidFromPeer(peerUid), supervisor, mirror },
            headers: {},
            isTty: false,
            mode: "remote",
            renderText: emit.render,
          }),
          input,
          archive,
        ),
      (verb, payload, token, activeStore, supervisor, mirror, peerUid) =>
        handleDaemonControlVerb({
          verb,
          payload,
          token,
          activeStore,
          ctx: { ...ctx, mode: "remote", hostUid: trustedUidFromPeer(peerUid), supervisor, mirror },
          stopFn: stopRef.current,
        }),
    );
    stopRef.current = d.stop;
    detach = registerShutdownHook(() => d.stop());
    const ready: VerbResult = {
      ok: true,
      verb: "up",
      stateModified: false,
      data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr },
      nextCommand: "capcli status",
    };
    const readyData = opts.pick !== undefined ? { picked: pickJsonField(ready.data, opts.pick) } : ready.data;
    if (opts.out !== undefined) writeConfinedClientFile(opts.out, utf8Bytes(JSON.stringify(readyData)), ctx.workspaceDir);
    const readyText = renderReadyText({ opts, format, ready, readyData, emit, isTty: ctx.isTty });
    if (!opts.quiet) emit.writeLine(readyText);
    await d.waitUntilStopped();
    return { ok: true, verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
  } catch (err) {
    await stopRef.current?.().catch(() => undefined);
    throw err;
  } finally {
    detach?.();
    try {
      syncDbHandle?.close();
    } finally {
      store.close();
    }
  }
}

function renderReadyText(input: {
  readonly opts: UpCommandOptions;
  readonly format: OutputFormat | undefined;
  readonly ready: VerbResult;
  readonly readyData: VerbResult["data"];
  readonly emit: UpCommandEmit;
  readonly isTty: boolean;
}): string {
  const { opts, format, ready, readyData, emit, isTty } = input;
  if (opts.out !== undefined) return format === "json" ? JSON.stringify({ out: opts.out }) : `out=${JSON.stringify(opts.out)}`;
  if (format === "json") return JSON.stringify(readyData);
  return emit.render({ ...ready, data: readyData }, isTty && opts.noColor !== true);
}
