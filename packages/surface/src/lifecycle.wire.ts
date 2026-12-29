import type { EngineStore } from "@capcli/engine";
import {
  assertEnvMatch,
  assertInstanceConfigNoDrift,
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  authenticatePermit,
} from "@capcli/engine";
import { openEngineStore } from "@capcli/engine";
import type { ParsedCommand, VerbResult } from "@capcli/protocol";
import { DiagCode, createCapcliError } from "@capcli/protocol";
import { detectStoreIsolation, fileExists, nowMs } from "@capcli/runtime";
import { dispatchControlVerb } from "./dispatch-control.wire.js";
import { runInitVerb } from "./init.wire.js";
import { resolveWorkspaceMirror } from "./mirror-sync.wire.js";
import { openExistingSurfaceStore } from "./store.wire.js";
import type { RemoteControlRpc, SurfaceContext } from "./surface.types.js";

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

const TRANSPORT_ONLY_VERBS: readonly string[] = Object.freeze(["up", "mcp", "query", "inspect"]);

async function routeDownVerb(
  ctx: SurfaceContext,
  parsed: Extract<ParsedCommand, { verb: "down" }>,
  permitToken: string | undefined,
  rpc: RemoteControlRpc,
): Promise<VerbResult> {
  if (ctx.endpoint === undefined)
    return { ok: true, verb: "down", stateModified: false, data: { stopped: false }, nextCommand: "capcli up" };
  const mirror = resolveWorkspaceMirror(ctx.workspaceDir, parsed.options.mirror);
  try {
    const remote = await rpc.invokeControlVerb(ctx.endpoint, "down", { mirror: mirror ?? null }, permitToken);
    return { ok: true, verb: "down", stateModified: remote.state_modified, data: { stopped: true }, nextCommand: "capcli up" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/unreachable; request not sent|ECONNREFUSED|ENOENT/.test(msg))
      return { ok: true, verb: "down", stateModified: false, data: { stopped: false }, nextCommand: "capcli up" };
    throw err;
  }
}

async function routeRemoteLifecycleVerb(
  ctx: SurfaceContext,
  parsed: ParsedCommand,
  permitToken: string | undefined,
  rpc: RemoteControlRpc,
): Promise<VerbResult | undefined> {
  if (parsed.verb === "init") return runInitVerb(ctx, parsed.options, parsed.positional, rpc);
  if (parsed.verb === "down") return routeDownVerb(ctx, parsed, permitToken, rpc);
  if (TRANSPORT_ONLY_VERBS.includes(parsed.verb)) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${parsed.verb} routes through daemon/TransportApp` });
  }
  return undefined;
}

const isRestoreVerb = (parsed: ParsedCommand): boolean => parsed.verb === "data" && parsed.positional[0] === "restore";

function assertExistingStoreDispatch(ctx: SurfaceContext, parsed: ParsedCommand, store: EngineStore): void {
  if (!isRestoreVerb(parsed)) {
    assertRuntimeEnvConfig();
    assertInstanceConfigNoDrift(store, ctx.stateDir);
    assertWorkspaceSystemManifest(ctx.workspaceDir);
  }
  if (isRestoreVerb(parsed) && !parsed.options.dryRun && !parsed.options.confirm)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "data restore requires --dry-run or --confirm" });
  if (isRestoreVerb(parsed) && !parsed.options.dryRun)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "stop daemon with capcli down before restore" });
}

function assertLocalStoreConfig(ctx: SurfaceContext, parsed: ParsedCommand, store: EngineStore): void {
  assertRuntimeEnvConfig();
  assertInstanceConfigNoDrift(store, ctx.stateDir);
  assertWorkspaceSystemManifest(ctx.workspaceDir);
  assertEnvMatch(store, parsed.options.env);
}

export async function dispatchVerb(
  ctx: SurfaceContext,
  parsed: ParsedCommand,
  rpc: RemoteControlRpc,
  existingStore?: EngineStore,
): Promise<VerbResult> {
  const permitToken = ctx.permitToken ?? parsed.options.permit;
  const routed = await routeRemoteLifecycleVerb(ctx, parsed, permitToken, rpc);
  if (routed !== undefined) return routed;
  if (existingStore !== undefined) {
    assertExistingStoreDispatch(ctx, parsed, existingStore);
    return dispatchControlVerb(existingStore, { ...ctx, permitToken }, parsed);
  }
  const restore = isRestoreVerb(parsed);
  const store = restore
    ? openEngineStore({ dbPath: ctx.storePath, mustExist: true, policy: { kind: "bootstrap" } })
    : openExistingSurfaceStore({ ...ctx, mustExist: true, requestedEnv: parsed.options.env });
  let storeOpen = true;
  let preAuth = ctx.preAuth;
  try {
    if (restore) {
      preAuth = authenticatePermit(store, { bearerToken: permitToken, hostUid: ctx.hostUid }, nowMs());
      storeOpen = false;
      store.close();
    } else if (fileExists(ctx.storePath)) {
      assertLocalStoreConfig(ctx, parsed, store);
    }
    return await dispatchControlVerb(store, { ...ctx, permitToken, preAuth }, parsed);
  } finally {
    if (storeOpen) store.close();
  }
}
