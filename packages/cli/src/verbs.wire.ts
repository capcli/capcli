import { assertEnvMatch, openEngineStore } from "@capcli/engine";
import { DATA_SUBCOMMANDS, type EngineStoreHandle, PERMIT_SUBCOMMANDS, createCapcliError } from "@capcli/protocol";
import { runEmitVerb } from "./actions.wire";
import { resolveSessionIdCore } from "./flags.core";
import { runInitVerb } from "./init.wire";
import { runDataVerb, runPermitVerb } from "./permit-data.wire";
import { invokeRpcControlVerb } from "./rpc.wire";
import { readEnvMapAdapter } from "./stdio.adapter";
import { runApplyVerb, runVerifyVerb } from "./surface-verify.wire";
import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { runStatusVerb } from "./views.wire";

type ControlRouteVerb = "status" | "emit" | "verify" | "apply" | "permit" | "data";

function localVerbRoutes(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  positional: readonly string[],
): Readonly<Record<ControlRouteVerb, () => Promise<VerbResult> | VerbResult>> {
  const target = positional[0] ?? "";
  const arg2 = positional[1] ?? "";
  const emitPayload = positional[1] ?? "";
  return {
    status: () => runStatusVerb(store, ctx, opts),
    emit: () => runEmitVerb(store, target, emitPayload, ctx, opts),
    verify: () => runVerifyVerb(store, ctx, { ...opts, sliceCell: opts.sliceCell ?? (target.length > 0 ? target : undefined) }),
    apply: () => runApplyVerb(store, ctx, opts, target),
    permit: () => {
      const sub = PERMIT_SUBCOMMANDS[target];
      if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown permit subcommand ${target}`);
      return runPermitVerb(store, ctx, sub, arg2, opts);
    },
    data: () => {
      const sub = DATA_SUBCOMMANDS[target];
      if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown data subcommand ${target}`);
      return runDataVerb(store, ctx, sub, arg2, opts);
    },
  };
}

export function dispatchControlVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  parsed: ParsedCommand,
): Promise<VerbResult> | VerbResult {
  const routeVerb = parsed.verb;
  if (
    routeVerb === "init" ||
    routeVerb === "up" ||
    routeVerb === "down" ||
    routeVerb === "mcp" ||
    routeVerb === "query" ||
    routeVerb === "inspect"
  ) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `${routeVerb} is not a control verb`);
  }
  return localVerbRoutes(store, ctx, parsed.options, parsed.positional)[routeVerb]();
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
    const remote = await invokeRpcControlVerb(ctx.endpoint, "down", { mirror: opts.mirror ?? null }, permitToken);
    return { verb: "down", stateModified: remote.state_modified, data: { stopped: true }, nextCommand: "capcli up" };
  }
  if (parsed.verb === "up" || parsed.verb === "mcp" || parsed.verb === "query" || parsed.verb === "inspect") {
    throw createCapcliError("E_CONTRACT_VIOLATION", `${parsed.verb} routes through daemon/TransportApp`);
  }
  return undefined;
}

export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand, existingStore?: EngineStoreHandle): Promise<VerbResult> {
  const session = resolveSessionIdCore(parsed.options.session, ctx.remoteMode ? {} : readEnvMapAdapter());
  const opts = session !== parsed.options.session ? { ...parsed.options, session } : parsed.options;
  const normalized = opts === parsed.options ? parsed : { ...parsed, options: opts };
  const permitToken = ctx.permitToken ?? opts.permit;
  const routed = await routeRemoteLifecycleVerb(ctx, normalized, opts, permitToken);
  if (routed !== undefined) return routed;
  if (existingStore !== undefined) return dispatchControlVerb(existingStore, { ...ctx, permitToken }, normalized);
  const store = openEngineStore(ctx.storePath);
  let storeOpen = true;
  try {
    const isRestore = parsed.verb === "data" && parsed.positional[0] === "restore";
    if (!isRestore) assertEnvMatch(store, opts.env);
    if (isRestore) {
      storeOpen = false;
      store.close();
    }
    return await dispatchControlVerb(store, { ...ctx, permitToken }, normalized);
  } finally {
    if (storeOpen) store.close();
  }
}
