import {
  assertEnvMatch,
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  authenticatePermit,
  detectStoreIsolation,
  openEngineStore,
  syncInstanceConfigForStore,
} from "@capcli/engine";
import {
  DiagCode,
  type EngineStoreHandle,
  type JcsObject,
  type OutputFormat,
  createCapcliError,
  pickJsonField,
  utf8Bytes,
} from "@capcli/protocol";
import type { VerbResult } from "@capcli/protocol";
import { fileExists, registerShutdownHook, writeConfinedClientFile } from "@capcli/runtime";
import { runUpDaemon } from "./daemon-boot.wire.js";
import { handleDaemonControlVerb } from "./daemon-control.wire.js";
import type { SyncDbHandle } from "./dyffr.types.js";
import { buildTransportDeps, invokeCapcliTransportWithFiles } from "./dyffr.wire.js";
import { runInitVerb } from "./init.wire.js";
import { type RpcRemoteResult, resolveDaemonBindSocket } from "./rpc-server.wire.js";
import { resolveWorkspaceMirror } from "./runtime.wire.js";
import type { ParsedCommand, RemoteControlRpc, SurfaceContext, SurfaceTextRenderer, UpBindPlan, UpCommandEmit } from "./surface.types.js";
import { openSyncCacheDb } from "./sync-cache.wire.js";
import { buildSyncDbConfig } from "./sync-options.core.js";
import { dispatchControlVerb } from "./verbs.wire.js";

export function assertCliEnvReady(): void {
  assertRuntimeEnvConfig();
}

export function assertOfflineDispatchAllowed(storePath: string, verb: string): void {
  if (verb === "verify" || detectStoreIsolation(storePath) !== "host-confined") return;
  throw createCapcliError({
    code: DiagCode.E_NEEDS_INPUT,
    remedy: "daemon offline in host-confined mode; connect via CAPCLI_ENDPOINT or start capcli up",
    culprit: "caller",
    nextCommand: "capcli up",
  });
}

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
    const readyText =
      opts.out !== undefined
        ? format === "json"
          ? JSON.stringify({ out: opts.out })
          : `out=${JSON.stringify(opts.out)}`
        : format === "json"
          ? JSON.stringify(readyData)
          : emit.render({ ...ready, data: readyData }, ctx.isTty && opts.noColor !== true);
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

async function routeRemoteLifecycleVerb(
  ctx: SurfaceContext,
  parsed: ParsedCommand,
  opts: VerbCommandOptions,
  permitToken: string | undefined,
  rpc: RemoteControlRpc,
): Promise<VerbResult | undefined> {
  if (parsed.verb === "init") return runInitVerb(ctx, opts, parsed.positional, rpc);
  if (parsed.verb === "down") {
    if (ctx.endpoint === undefined) return { verb: "down", stateModified: false, data: { stopped: false }, nextCommand: "capcli up" };
    const mirror = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
    try {
      const remote = await rpc.invokeControlVerb(ctx.endpoint, "down", { mirror: mirror ?? null }, permitToken);
      return { verb: "down", stateModified: remote.state_modified, data: { stopped: true }, nextCommand: "capcli up" };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/unreachable; request not sent|ECONNREFUSED|ENOENT/.test(msg))
        return { verb: "down", stateModified: false, data: { stopped: false }, nextCommand: "capcli up" };
      throw err;
    }
  }
  if (parsed.verb === "up" || parsed.verb === "mcp" || parsed.verb === "query" || parsed.verb === "inspect") {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${parsed.verb} routes through daemon/TransportApp` });
  }
  return undefined;
}

const isRestoreVerb = (parsed: ParsedCommand): boolean => parsed.verb === "data" && parsed.positional[0] === "restore";

function assertExistingStoreDispatch(ctx: SurfaceContext, parsed: ParsedCommand, store: EngineStoreHandle): void {
  if (!isRestoreVerb(parsed)) {
    assertRuntimeEnvConfig();
    syncInstanceConfigForStore(store);
    assertWorkspaceSystemManifest(ctx.workspaceDir);
  }
  if (isRestoreVerb(parsed) && !parsed.options.dryRun && !parsed.options.confirm)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "data restore requires --dry-run or --confirm" });
  if (isRestoreVerb(parsed) && !parsed.options.dryRun)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "stop daemon with capcli down before restore" });
}

function syncLocalStoreConfig(ctx: SurfaceContext, parsed: ParsedCommand, store: EngineStoreHandle): void {
  assertRuntimeEnvConfig();
  syncInstanceConfigForStore(store);
  assertWorkspaceSystemManifest(ctx.workspaceDir);
  assertEnvMatch(store, parsed.options.env);
}

export async function dispatchVerb(
  ctx: SurfaceContext,
  parsed: ParsedCommand,
  rpc: RemoteControlRpc,
  existingStore?: EngineStoreHandle,
): Promise<VerbResult> {
  const permitToken = ctx.permitToken ?? parsed.options.permit;
  const routed = await routeRemoteLifecycleVerb(ctx, parsed, parsed.options, permitToken, rpc);
  if (routed !== undefined) return routed;
  if (existingStore !== undefined) {
    assertExistingStoreDispatch(ctx, parsed, existingStore);
    return dispatchControlVerb(existingStore, { ...ctx, permitToken }, parsed);
  }
  const store = openEngineStore(ctx.storePath, { lazy: true, mustExist: true });
  let storeOpen = true;
  let preAuth = ctx.preAuth;
  try {
    const isRestore = parsed.verb === "data" && parsed.positional[0] === "restore";
    if (isRestore) {
      preAuth = authenticatePermit(store, { bearerToken: permitToken, hostUid: ctx.hostUid });
      storeOpen = false;
      store.close();
    } else if (fileExists(ctx.storePath)) {
      syncLocalStoreConfig(ctx, parsed, store);
    }
    return await dispatchControlVerb(store, { ...ctx, permitToken, preAuth }, parsed);
  } finally {
    if (storeOpen) store.close();
  }
}
