import {
  assertEnvMatch,
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  openEngineStore,
  syncInstanceConfigForStore,
} from "@capcli/engine";
import { type OutputFormat, pickJsonField, utf8Bytes } from "@capcli/protocol";
import type { VerbResult } from "@capcli/protocol";
import { registerShutdownHook, writeConfinedClientFile } from "@capcli/runtime";
import { runUpDaemon } from "./daemon-boot.wire.js";
import { handleDaemonControlVerb } from "./daemon-control.wire.js";
import type { SyncDbHandle } from "./dyffr.types.js";
import { buildTransportDeps, invokeCapcliTransportWithFiles } from "./dyffr.wire.js";
import { resolveWorkspaceMirror } from "./mirror-sync.wire.js";
import { resolveDaemonBindSocket } from "./rpc-server.wire.js";
import type { SurfaceContext, UpBindPlan, UpCommandEmit, VerbCommandOptions } from "./surface.types.js";
import { openSyncCacheDb } from "./sync-cache.wire.js";
import { buildSyncDbConfig } from "./sync-options.core.js";

export async function runUpCommand(
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  format: OutputFormat | undefined,
  bind: UpBindPlan,
  emit: UpCommandEmit,
): Promise<VerbResult> {
  const { webhookAddr, rpcAddr, tls, allowPlaintextNonLoopback } = bind;
  const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
  assertRuntimeEnvConfig();
  assertWorkspaceSystemManifest(ctx.workspaceDir);
  const store = openEngineStore(ctx.storePath, { mustExist: true });
  syncInstanceConfigForStore(store);
  let syncDbHandle: SyncDbHandle | undefined;
  let storeOwned = true;
  try {
    syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
    const handle = syncDbHandle;
    const env = assertEnvMatch(store, opts.env);
    const rpcEndpoint = resolveDaemonBindSocket(ctx.stateDir, rpcAddr);
    const daemonCtx: SurfaceContext = { ...ctx, endpoint: rpcEndpoint };
    const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
    storeOwned = mirrorUri === undefined || opts.recovery === true;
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
      },
      (input, archive, activeStore) =>
        invokeCapcliTransportWithFiles(
          buildTransportDeps({
            store: activeStore ?? store,
            syncDbHandle: handle,
            ctx: daemonCtx,
            headers: {},
            isTty: false,
            remoteMode: true,
            renderText: emit.render,
          }),
          input,
          archive,
        ),
      (verb, payload, token, activeStore) => handleDaemonControlVerb({ verb, payload, token, activeStore, ctx, stopFn: stopRef.current }),
    );
    stopRef.current = d.stop;
    const detach = registerShutdownHook(() => d.stop());
    const ready: VerbResult = {
      verb: "up",
      stateModified: false,
      data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr },
      nextCommand: "capcli status",
    };
    const readyData = opts.pick !== undefined ? { picked: pickJsonField(ready.data, opts.pick) } : ready.data;
    if (opts.out !== undefined) writeConfinedClientFile(opts.out, utf8Bytes(JSON.stringify(readyData)), ctx.workspaceDir);
    const readyText = renderReadyText({ opts, format, ready, readyData, emit, isTty: ctx.isTty });
    if (!opts.quiet) emit.writeLine(readyText);
    try {
      await d.waitUntilStopped();
    } finally {
      detach();
    }
    return { verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
  } finally {
    syncDbHandle?.close();
    if (storeOwned) store.close();
  }
}

function renderReadyText(input: {
  readonly opts: VerbCommandOptions;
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
