import {
  assertEnvMatch,
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  authenticatePermit,
  detectStoreIsolation,
  openEngineStore,
  syncInstanceConfigForStore,
} from "@capcli/engine";
import { DiagCode, type EngineStoreHandle, createCapcliError } from "@capcli/protocol";
import type { VerbResult } from "@capcli/protocol";
import { fileExists } from "@capcli/runtime";
import { runInitVerb } from "./init.wire.js";
import { resolveWorkspaceMirror } from "./mirror-sync.wire.js";
import type { ParsedCommand, RemoteControlRpc, SurfaceContext, VerbCommandOptions } from "./surface.types.js";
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
