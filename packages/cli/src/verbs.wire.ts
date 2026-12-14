import { assertEnvMatch, openEngineStore } from "@capcli/engine";
import { DATA_SUBCOMMANDS, type EngineStoreHandle, FROZEN_LIMITS, PERMIT_SUBCOMMANDS, createCapcliError } from "@capcli/protocol";
import { runEmitVerb } from "./actions.wire";
import { runUpDaemon } from "./daemon.wire";
import { buildSyncDbConfigCore } from "./dyffr.core";
import { invokeCapcliTransport } from "./dyffr.wire";
import { formatControlResultCore } from "./format.core";
import { runInitVerb } from "./init.wire";
import { runDataVerb, runPermitVerb } from "./permit-data.wire";
import { invokeRpcControlVerb } from "./rpc.wire";
import { registerShutdownHookAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
import { runApplyVerb, runVerifyVerb } from "./surface-verify.wire";
import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { runStatusVerb } from "./views.wire";

function daemonTransportDeps(store: EngineStoreHandle, ctx: SurfaceContext) {
  return {
    store,
    workspaceDir: ctx.workspaceDir,
    stateDir: ctx.stateDir,
    endpoint: ctx.endpoint,
    permitToken: ctx.permitToken,
    peerUid: ctx.peerUid,
    hostUid: ctx.hostUid,
    headers: {},
    isTty: false,
    syncDb: buildSyncDbConfigCore(ctx.workspaceDir, ctx.stateDir),
  };
}

async function runUpRoute(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
  const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
  const d = await runUpDaemon(
    store,
    {
      env: opts.env ?? "dev",
      stateDir: ctx.stateDir,
      mirrorUri: opts.mirror,
      webhookAddr: opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
      rpcAddr: opts.rpcAddr,
      recovery: opts.recovery,
    },
    (input, archive, activeStore) => invokeCapcliTransport(daemonTransportDeps(activeStore ?? store, ctx), dispatchVerb, input, archive),
    async (verb) => {
      if (verb !== "down" || stopRef.current === undefined) {
        throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
      }
      await stopRef.current();
      return { state_modified: false, data: { stopped: true } };
    },
  );
  stopRef.current = d.stop;
  const detach = registerShutdownHookAdapter(() => d.stop());
  const ready: VerbResult = {
    verb: "up",
    stateModified: false,
    data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr },
    nextCommand: "capcli status",
  };
  writeStdoutFrameAdapter(formatControlResultCore(ready, ctx.isTty, stringWidthAdapter));
  try {
    await d.waitUntilStopped();
  } finally {
    detach();
  }
  return { verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
}

type LocalRouteVerb = "up" | "status" | "emit" | "verify" | "apply" | "permit" | "data";

function localVerbRoutes(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  positional: readonly string[],
): Readonly<Record<LocalRouteVerb, () => Promise<VerbResult> | VerbResult>> {
  const target = positional[0] ?? "";
  const arg2 = positional[1] ?? "";
  const emitPayload = positional[1] ?? "{}";
  return {
    up: () => runUpRoute(store, ctx, opts),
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

export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand, existingStore?: EngineStoreHandle): Promise<VerbResult> {
  const opts = parsed.options;
  const permitToken = ctx.permitToken ?? opts.permit;
  if (parsed.verb === "init") return runInitVerb(ctx.workspaceDir, opts, parsed.positional);
  if (parsed.verb === "down") {
    if (ctx.endpoint === undefined) throw createCapcliError("E_IO_UPSTREAM", "daemon is not running");
    const remote = await invokeRpcControlVerb(ctx.endpoint, "down", { mirror: opts.mirror ?? null }, permitToken);
    return { verb: "down", stateModified: remote.state_modified, data: { stopped: true }, nextCommand: "capcli up" };
  }
  if (parsed.verb === "mcp" || parsed.verb === "query" || parsed.verb === "inspect") {
    throw createCapcliError("E_CONTRACT_VIOLATION", `${parsed.verb} routes through TransportApp/MCP`);
  }
  const routeVerb: LocalRouteVerb = parsed.verb;
  if (existingStore !== undefined) return localVerbRoutes(existingStore, { ...ctx, permitToken }, opts, parsed.positional)[routeVerb]();
  const store = openEngineStore(ctx.storePath);
  try {
    if (opts.env !== undefined) assertEnvMatch(store, opts.env);
    return await localVerbRoutes(store, { ...ctx, permitToken }, opts, parsed.positional)[routeVerb]();
  } finally {
    store.close();
  }
}
