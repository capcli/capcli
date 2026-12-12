import { type EngineStoreHandle, openEngineStore } from "@capcli/engine";
import { createCapcliError } from "@capcli/protocol";
import { runApplyVerb, runEmitVerb } from "./actions.wire";
import { runDownDaemon, runUpDaemon } from "./daemon.wire";
import { createCapcliTransportApp } from "./dyffr.wire";
import { formatControlResultCore } from "./format.core";
import { runInitVerb } from "./init.wire";
import { runDataVerb, runPermitVerb } from "./permit-data.wire";
import { invokeRpcControlVerb } from "./rpc.wire";
import { registerShutdownHookAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
import { runVerifyVerb } from "./surface-verify.wire";
import type {
  CapcliVerb,
  DataSubcommand,
  ParsedCommand,
  PermitSubcommand,
  SurfaceContext,
  VerbCommandOptions,
  VerbResult,
} from "./surface.types";
import { runStatusVerb, runViewVerb } from "./views.wire";

const PERMIT_SUBS: Readonly<Record<string, PermitSubcommand>> = {
  list: "list",
  inspect: "inspect",
  grant: "grant",
  revoke: "revoke",
  "secret-set": "secret-set",
  "secret-reload": "secret-reload",
  approve: "approve",
};

const DATA_SUBS: Readonly<Record<string, DataSubcommand>> = {
  backup: "backup",
  restore: "restore",
  "blob-put": "blob-put",
  "blob-get": "blob-get",
  repair: "repair",
  "reconcile-io": "reconcile-io",
};

function localVerbRoutes(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  positional: readonly string[],
): Readonly<Record<CapcliVerb, () => Promise<VerbResult> | VerbResult>> {
  const target = positional[0] ?? "";
  const arg2 = positional[1] ?? "";
  const emitPayload = positional[1] ?? "{}";
  return {
    init: () => runInitVerb(ctx.workspaceDir, opts, positional),
    mcp: () => ({ verb: "mcp", stateModified: false, data: { serving: true }, nextCommand: "capcli status" }),
    up: async () => {
      const app = createCapcliTransportApp(
        {
          store,
          workspaceDir: ctx.workspaceDir,
          stateDir: ctx.stateDir,
          endpoint: ctx.endpoint,
          permitToken: ctx.permitToken,
          peerUid: ctx.peerUid,
          hostUid: ctx.hostUid,
          headers: {},
          isTty: false,
          syncDb: {
            dbPath: `${ctx.workspaceDir}/.capcli/worktree/surface_sync.db`,
            hmacKeyPath: `${ctx.stateDir}/private/keys/dyffr_hmac.key`,
            protocolVer: 1,
            maxBaselinesPerScope: 8,
          },
        },
        dispatchVerb,
      );
      const daemonHandle: { current?: { stop: () => Promise<void>; waitUntilStopped: () => Promise<void> } } = {};
      const d = await runUpDaemon(
        store,
        {
          env: opts.env ?? "dev",
          stateDir: ctx.stateDir,
          mirrorUri: opts.mirror,
          webhookAddr: opts.webhookAddr ?? "127.0.0.1:8080",
          rpcAddr: opts.rpcAddr,
          recovery: opts.recovery,
        },
        app.invoke,
        async (verb) => {
          if (verb === "down" && daemonHandle.current !== undefined) {
            const downRes = await runDownDaemon(
              store,
              {
                rpcEndpoint: d.rpcEndpoint,
                webhookAddr: d.webhookAddr,
                stop: daemonHandle.current.stop,
                waitUntilStopped: daemonHandle.current.waitUntilStopped,
              },
              opts.mirror,
            );
            return { state_modified: downRes.stateModified, data: downRes.data };
          }
          throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
        },
      );
      daemonHandle.current = d;
      const detach = registerShutdownHookAdapter(() => d.stop());
      const readyResult: VerbResult = {
        verb: "up",
        stateModified: false,
        data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr },
        nextCommand: "capcli status",
      };
      writeStdoutFrameAdapter(formatControlResultCore(readyResult, ctx.isTty, (t) => t.length));
      try {
        await d.waitUntilStopped();
      } finally {
        detach();
        store.close();
      }
      return { verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
    },
    down: async () => {
      if (ctx.endpoint === undefined) throw createCapcliError("E_IO_UPSTREAM", "daemon is not running");
      const remote = await invokeRpcControlVerb(ctx.endpoint, "down", { mirror: opts.mirror ?? null }, ctx.permitToken);
      return { verb: "down", stateModified: remote.state_modified, data: { stopped: true }, nextCommand: "capcli up" };
    },
    status: () => runStatusVerb(store, ctx, opts),
    inspect: () => runViewVerb(store, "inspect", target, arg2, ctx, opts),
    query: () => runViewVerb(store, "query", target, arg2, ctx, opts),
    emit: () => runEmitVerb(store, target, emitPayload, ctx, opts),
    verify: () => runVerifyVerb(store, ctx, { ...opts, sliceCell: opts.sliceCell ?? (target.length > 0 ? target : undefined) }),
    apply: () => runApplyVerb(store, ctx, opts, target),
    permit: () => {
      const sub = PERMIT_SUBS[target];
      if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown permit subcommand ${target}`);
      return runPermitVerb(store, ctx, sub, arg2, opts);
    },
    data: () => {
      const sub = DATA_SUBS[target];
      if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown data subcommand ${target}`);
      return runDataVerb(store, ctx, sub, arg2, opts);
    },
  };
}

export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand, existingStore?: EngineStoreHandle): Promise<VerbResult> {
  const opts = parsed.options;
  const permitToken = ctx.permitToken ?? opts.permit;
  if (parsed.verb === "init") return runInitVerb(ctx.workspaceDir, opts, parsed.positional);
  if (existingStore !== undefined) return localVerbRoutes(existingStore, { ...ctx, permitToken }, opts, parsed.positional)[parsed.verb]();
  const store = openEngineStore(ctx.storePath);
  try {
    return await localVerbRoutes(store, { ...ctx, permitToken }, opts, parsed.positional)[parsed.verb]();
  } finally {
    if (parsed.verb !== "up") store.close();
  }
}
