import {
  type RpcTlsFlagOptions,
  formatControlResult,
  formatSurfaceResult,
  invokeRpcControlVerb,
  normalizeBindAddr,
  normalizeRpcAddr,
  stringWidth,
  validateUpTls,
  writePrimaryFrame,
} from "@capcli/client";
import {
  assertEnvMatch,
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  authenticatePermit,
  openEngineStore,
  syncInstanceConfigForStore,
} from "@capcli/engine";
import { DiagCode, pickJsonField } from "@capcli/protocol";
import { type EngineStoreHandle, FROZEN_LIMITS, type OutputFormat, createCapcliError } from "@capcli/protocol";
import { registerShutdownHook, writeConfinedClientFile } from "@capcli/runtime";
import { fileExists } from "@capcli/runtime";
import {
  type ParsedCommand,
  type SurfaceContext,
  type SyncDbHandle,
  type VerbCommandOptions,
  type VerbResult,
  buildSyncDbConfig,
  buildTransportDeps,
  dispatchControlVerb,
  handleDaemonControlVerb,
  invokeCapcliTransportWithFiles,
  openSyncCacheDb,
  resolveDaemonBindSocket,
  resolveWorkspaceMirror,
  runUpDaemon,
} from "@capcli/surface";
import { encodeUtf8 } from "@dyffr/contracts";
import { runInitVerb } from "./init.wire.js";

function readyLine(
  ready: VerbResult,
  readyData: VerbResult["data"],
  opts: VerbCommandOptions,
  format: OutputFormat | undefined,
  isTty: boolean,
): string {
  if (opts.out !== undefined) return format === "json" ? JSON.stringify({ out: opts.out }) : `out=${JSON.stringify(opts.out)}`;
  if (format === "json") return JSON.stringify(readyData);
  return formatControlResult({ ...ready, data: readyData }, isTty && opts.noColor !== true, stringWidth);
}

const resolveUpRpc = (
  opts: VerbCommandOptions,
  tlsOpts: RpcTlsFlagOptions | undefined,
): {
  readonly rpcAddr: string | undefined;
  readonly tls: { readonly cert: string; readonly key: string; readonly ca: string | undefined } | undefined;
  readonly allowPlaintextNonLoopback: boolean | undefined;
} => {
  const rpcAddr =
    opts.rpcAddr !== undefined
      ? normalizeRpcAddr(opts.rpcAddr, opts.rpcAddr.startsWith("https://") && tlsOpts?.cert !== undefined ? "init" : "up")
      : undefined;
  validateUpTls({
    ...(rpcAddr !== undefined ? { rpc_addr: rpcAddr } : {}),
    ...(tlsOpts?.cert !== undefined ? { rpc_tls_cert: tlsOpts.cert } : {}),
    ...(tlsOpts?.key !== undefined ? { rpc_tls_key: tlsOpts.key } : {}),
    ...(tlsOpts?.ca !== undefined ? { rpc_tls_ca: tlsOpts.ca } : {}),
    ...(tlsOpts?.allowPlaintextNonLoopback !== undefined ? { rpc_allow_plaintext_nonloopback: tlsOpts.allowPlaintextNonLoopback } : {}),
  });
  return {
    rpcAddr,
    tls: tlsOpts?.cert !== undefined && tlsOpts.key !== undefined ? { cert: tlsOpts.cert, key: tlsOpts.key, ca: tlsOpts.ca } : undefined,
    allowPlaintextNonLoopback: tlsOpts?.allowPlaintextNonLoopback,
  };
};

export async function runUpCommand(
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  format?: OutputFormat,
  tlsOpts?: RpcTlsFlagOptions,
): Promise<VerbResult> {
  const webhookAddr = normalizeBindAddr("--webhook-addr", opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR);
  const { rpcAddr, tls, allowPlaintextNonLoopback } = resolveUpRpc(opts, tlsOpts);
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
    const renderText = (result: VerbResult, isTty: boolean): string => formatSurfaceResult(result, isTty, stringWidth);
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
            renderText,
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
    if (opts.out !== undefined) writeConfinedClientFile(opts.out, encodeUtf8(JSON.stringify(readyData)), ctx.workspaceDir);
    if (!opts.quiet) writePrimaryFrame(readyLine(ready, readyData, opts, format, ctx.isTty));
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
    if (ctx.endpoint === undefined) return { verb: "down", stateModified: false, data: { stopped: false }, nextCommand: "capcli up" };
    const mirror = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
    try {
      const remote = await invokeRpcControlVerb(ctx.endpoint, "down", { mirror: mirror ?? null }, permitToken);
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

export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand, existingStore?: EngineStoreHandle): Promise<VerbResult> {
  const permitToken = ctx.permitToken ?? parsed.options.permit;
  const routed = await routeRemoteLifecycleVerb(ctx, parsed, parsed.options, permitToken);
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
