import { type EngineStoreHandle, openEngineStore } from "@capcli/engine";
import { verifySystemArchive } from "@capcli/governance";
import type { CliEnvelope } from "@capcli/protocol";
import { runApplyVerb, runDataVerb, runEmitVerb, runPermitVerb } from "./actions.wire";
import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
import { runDownDaemon, runUpDaemon } from "./daemon.wire";
import { createCapcliTransportApp } from "./dyffr.wire";
import { okEnvelope } from "./envelope.core";
import { parseVerbCommandCore } from "./flags.core";
import { runInitVerb } from "./init.wire";
import { runCapcliMcpServer } from "./mcp.wire";
import { invokeRpcVerb, resolveRpcEndpoint } from "./rpc.wire";
import { verifySurfaceConformance } from "./surface-verify.wire";
import type {
  CapcliVerb,
  DaemonHandle,
  DataSubcommand,
  PermitSubcommand,
  RpcFrame,
  SurfaceContext,
  VerbCommandOptions,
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

export async function runVerifyVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<CliEnvelope> {
  const archive = collectWorktreeArchive(ctx.workspaceDir, opts.sliceCell);
  const report = await verifySystemArchive(store, archive, {
    fast: opts.fast,
    contractsOnly: opts.contractsOnly,
    inferRights: opts.inferRights,
    sliceCell: opts.sliceCell,
    noSurface: opts.noSurface,
  });
  if (!opts.noSurface) verifySurfaceConformance(ctx.workspaceDir, report);
  if (opts.bundleOut !== undefined && report.staged_bundle !== undefined)
    writeBundleExportFiles(opts.bundleOut, report.staged_bundle.cell_js_files);
  return okEnvelope("verify", false, { ok: report.ok, bundle_sha256: report.bundle_sha256 }, opts);
}

function localVerbRoutes(
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  target: string,
  arg2: string,
  emitPayload: string,
  permitToken: string | undefined,
): Readonly<Record<CapcliVerb, () => Promise<CliEnvelope>>> {
  return {
    init: () => runInitVerb(ctx.workspaceDir, opts),
    mcp: async () => {
      await runCapcliMcpServer(createCapcliTransportApp(ctx.storePath, ctx.outputFormat));
      return okEnvelope("mcp", false, { serving: true }, opts);
    },
    up: async () => {
      const d = await runUpDaemon(openEngineStore(ctx.storePath), {
        env: opts.env ?? "dev",
        mirrorUri: opts.mirror,
        webhookAddr: "127.0.0.1:8080",
      });
      return okEnvelope("up", false, { rpc: d.rpcEndpoint, webhook: d.webhookAddr }, opts);
    },
    down: async () => {
      const handle: DaemonHandle = { rpcEndpoint: resolveRpcEndpoint(opts.env), webhookAddr: "", stop: () => Promise.resolve() };
      return runDownDaemon(openEngineStore(ctx.storePath), handle, opts.mirror);
    },
    status: () => Promise.resolve(runStatusVerb(openEngineStore(ctx.storePath), permitToken, opts)),
    inspect: () => Promise.resolve(runViewVerb(openEngineStore(ctx.storePath), "inspect", target, opts)),
    query: () => Promise.resolve(runViewVerb(openEngineStore(ctx.storePath), "query", target, opts)),
    emit: () => Promise.resolve(runEmitVerb(openEngineStore(ctx.storePath), target, emitPayload, ctx, opts)),
    verify: () => runVerifyVerb(openEngineStore(ctx.storePath), ctx, opts),
    apply: () => runApplyVerb(openEngineStore(ctx.storePath), null, opts),
    permit: () => Promise.resolve(runPermitVerb(openEngineStore(ctx.storePath), PERMIT_SUBS[target] ?? "list", arg2, opts)),
    data: () => Promise.resolve(runDataVerb(openEngineStore(ctx.storePath), DATA_SUBS[target] ?? "backup", arg2, opts)),
  };
}

export async function dispatchVerb(ctx: SurfaceContext, argv: readonly string[]): Promise<CliEnvelope> {
  const parsed = parseVerbCommandCore(argv);
  const opts = parsed.options;
  const target = parsed.positional[0] ?? "";
  const arg2 = parsed.positional[1] ?? "";
  const emitPayload = parsed.positional[1] ?? "{}";
  const permitToken = ctx.permitToken ?? opts.permit;
  if (parsed.verb !== "init" && parsed.verb !== "up" && parsed.verb !== "mcp" && ctx.endpoint !== undefined) {
    const frame: RpcFrame = {
      verb: parsed.verb,
      payload: { positional: parsed.positional },
      scopeKey: opts.scopeKey,
      intent: opts.intent,
    };
    return invokeRpcVerb(ctx.endpoint, frame, permitToken);
  }
  return localVerbRoutes(ctx, opts, target, arg2, emitPayload, permitToken)[parsed.verb]();
}
