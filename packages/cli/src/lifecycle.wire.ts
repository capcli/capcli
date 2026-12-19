import { assertEnvMatch, authenticatePermit, openEngineStore } from "@capcli/engine";
import { type EngineStoreHandle, FROZEN_LIMITS, type OutputFormat, createCapcliError } from "@capcli/protocol";
import {
  type ParsedCommand,
  type SurfaceContext,
  type SyncDbHandle,
  type VerbCommandOptions,
  type VerbResult,
  buildSyncDbConfigCore,
  buildTransportDeps,
  dispatchControlVerb,
  handleDaemonControlVerb,
  invokeCapcliTransportWithFiles,
  openSyncCacheDb,
  registerShutdownHookAdapter,
  resolveDaemonBindSocket,
  resolveWorkspaceMirrorAdapter,
  runUpDaemon,
} from "@capcli/surface";
import { formatControlResultCore, formatSurfaceResultCore } from "./format.core";
import { runInitVerb } from "./init.wire";
import { invokeRpcControlVerb } from "./rpc-client.wire";
import { stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";

export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions, format?: OutputFormat): Promise<VerbResult> {
  const store = openEngineStore(ctx.storePath);
  const mirrorUri = resolveWorkspaceMirrorAdapter(ctx.workspaceDir, opts.mirror);
  let syncDbHandle: SyncDbHandle | undefined;
  let storeOwned = true;
  try {
    syncDbHandle = openSyncCacheDb(buildSyncDbConfigCore(ctx.stateDir));
    const handle = syncDbHandle;
    const env = assertEnvMatch(store, opts.env);
    const rpcEndpoint = resolveDaemonBindSocket(ctx.stateDir, opts.rpcAddr);
    const renderText = (result: VerbResult, isTty: boolean): string => formatSurfaceResultCore(result, isTty, stringWidthAdapter);
    const daemonCtx: SurfaceContext = { ...ctx, endpoint: rpcEndpoint };
    const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
    // Single ownership rule (mirrors bootDaemonStore): when a mirror lease is
    // claimed, boot closes the caller's handle and the daemon fully owns the
    // reopened activeStore; in every other case the caller's handle stays open
    // and must be closed here.
    storeOwned = mirrorUri === undefined || opts.recovery === true;
    const d = await runUpDaemon(
      store,
      {
        env,
        workspaceDir: ctx.workspaceDir,
        stateDir: ctx.stateDir,
        mirrorUri,
        webhookAddr: opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
        rpcAddr: opts.rpcAddr,
        recovery: opts.recovery,
      },
      (input, archive, activeStore) =>
        invokeCapcliTransportWithFiles(
          buildTransportDeps(activeStore ?? store, handle, daemonCtx, {}, false, true, renderText),
          input,
          archive,
        ),
      (verb, payload, token, activeStore) => handleDaemonControlVerb(verb, payload, token, activeStore, ctx, stopRef.current),
    );
    stopRef.current = d.stop;
    const detach = registerShutdownHookAdapter(() => d.stop());
    const ready: VerbResult = {
      verb: "up",
      stateModified: false,
      data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr },
      nextCommand: "capcli status",
    };
    if (!opts.quiet) {
      writeStdoutFrameAdapter(
        format === "json"
          ? JSON.stringify(ready.data)
          : formatControlResultCore(ready, ctx.isTty && opts.noColor !== true, stringWidthAdapter),
      );
    }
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

async function routeRemoteLifecycleVerb(
  ctx: SurfaceContext,
  parsed: ParsedCommand,
  opts: VerbCommandOptions,
  permitToken: string | undefined,
): Promise<VerbResult | undefined> {
  if (parsed.verb === "init") return runInitVerb(ctx, opts, parsed.positional);
  if (parsed.verb === "down") {
    if (ctx.endpoint === undefined) throw createCapcliError("E_IO_UPSTREAM", "daemon is not running");
    const mirror = resolveWorkspaceMirrorAdapter(ctx.workspaceDir, opts.mirror);
    const remote = await invokeRpcControlVerb(ctx.endpoint, "down", { mirror: mirror ?? null }, permitToken);
    return { verb: "down", stateModified: remote.state_modified, data: { stopped: true }, nextCommand: "capcli up" };
  }
  if (parsed.verb === "up" || parsed.verb === "mcp" || parsed.verb === "query" || parsed.verb === "inspect") {
    throw createCapcliError("E_CONTRACT_VIOLATION", `${parsed.verb} routes through daemon/TransportApp`);
  }
  return undefined;
}

export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand, existingStore?: EngineStoreHandle): Promise<VerbResult> {
  // Session IDs are resolved exactly once at the pipeline entry (channel.wire
  // runCliMain for the CLI shell, dyffr-dispatch.wire for the transport path),
  // so the parsed options already carry the resolved value here.
  const permitToken = ctx.permitToken ?? parsed.options.permit;
  const routed = await routeRemoteLifecycleVerb(ctx, parsed, parsed.options, permitToken);
  if (routed !== undefined) return routed;
  if (existingStore !== undefined) {
    if (parsed.verb === "data" && parsed.positional[0] === "restore") {
      throw createCapcliError("E_CONTRACT_VIOLATION", "stop daemon with capcli down before restore");
    }
    return dispatchControlVerb(existingStore, { ...ctx, permitToken }, parsed);
  }
  const store = openEngineStore(ctx.storePath);
  let storeOpen = true;
  let preAuth = ctx.preAuth;
  try {
    const isRestore = parsed.verb === "data" && parsed.positional[0] === "restore";
    if (isRestore) {
      preAuth = authenticatePermit(store, { bearerToken: permitToken, hostUid: ctx.hostUid });
      storeOpen = false;
      store.close();
    } else {
      assertEnvMatch(store, parsed.options.env);
    }
    return await dispatchControlVerb(store, { ...ctx, permitToken, preAuth }, parsed);
  } finally {
    if (storeOpen) store.close();
  }
}
