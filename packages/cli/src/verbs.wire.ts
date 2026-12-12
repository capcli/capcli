import { type EngineStoreHandle, openEngineStore } from "@capcli/engine";
import { verifySystemArchive } from "@capcli/governance";
import { CapcliDomainError, createCapcliError, createDiagnostic } from "@capcli/protocol";
import { runApplyVerb, runDataVerb, runEmitVerb, runPermitVerb } from "./actions.wire";
import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
import { runDownDaemon, runUpDaemon } from "./daemon.wire";
import { runInitVerb } from "./init.wire";
import { narrowJcsRecordCore } from "./jcs-record.core";
import { invokeRpcVerb } from "./rpc.wire";
import { verifySurfaceConformance } from "./surface-verify.wire";
import type {
  CapcliVerb,
  DataSubcommand,
  ParsedCommand,
  PermitSubcommand,
  RpcFrame,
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

const RPC_FORWARDED: readonly CapcliVerb[] = ["status", "inspect", "query", "emit", "verify", "apply", "permit", "data", "down"];

export async function runVerifyVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
  const archive = collectWorktreeArchive(ctx.workspaceDir, opts.sliceCell);
  const report = await verifySystemArchive(store, archive, {
    fast: opts.fast,
    contractsOnly: opts.contractsOnly,
    inferRights: opts.inferRights,
    sliceCell: opts.sliceCell,
    noSurface: opts.noSurface,
  });
  if (!opts.noSurface) verifySurfaceConformance(ctx.workspaceDir, report);
  if (!report.ok) {
    const diag = report.stages.flatMap((s) => s.diagnostics)[0];
    throw new CapcliDomainError("VerifyError", 1, diag ?? createDiagnostic("E_VERIFY_COMPILE", "verify failed", "cell"));
  }
  if (opts.bundleOut !== undefined && report.staged_bundle !== undefined)
    writeBundleExportFiles(opts.bundleOut, report.staged_bundle.cell_js_files);
  return {
    verb: "verify",
    stateModified: false,
    data: { ok: report.ok, bundle_sha256: report.bundle_sha256 },
    bundleSha: report.bundle_sha256,
    nextCommand: report.ok ? "capcli apply" : "capcli verify --fast",
  };
}

function buildRpcFrame(parsed: ParsedCommand): RpcFrame {
  return {
    verb: parsed.verb,
    payload: { positional: parsed.positional },
    scopeKey: parsed.options.scopeKey,
    intent: parsed.options.intent,
  };
}

function localVerbRoutes(
  store: EngineStoreHandle | null,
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
      const db = store ?? openEngineStore(ctx.storePath);
      const d = await runUpDaemon(
        db,
        {
          env: opts.env ?? "dev",
          stateDir: ctx.stateDir,
          mirrorUri: opts.mirror,
          webhookAddr: opts.webhookAddr ?? "127.0.0.1:8080",
          rpcAddr: opts.rpcAddr,
          recovery: opts.recovery,
        },
        (frame, permitToken) =>
          dispatchVerb(
            { ...ctx, permitToken },
            { verb: frame.verb, positional: [], options: { scopeKey: frame.scopeKey, intent: frame.intent } },
          ),
      );
      return { verb: "up", stateModified: false, data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr }, nextCommand: "capcli status" };
    },
    down: async () => {
      if (ctx.endpoint === undefined) throw createCapcliError("E_IO_UPSTREAM", "daemon is not running");
      return runDownDaemon(
        store ?? openEngineStore(ctx.storePath),
        { rpcEndpoint: ctx.endpoint, webhookAddr: "", stop: async () => undefined },
        opts.mirror,
      );
    },
    status: () => runStatusVerb(store ?? openEngineStore(ctx.storePath), ctx, opts),
    inspect: () => runViewVerb(store ?? openEngineStore(ctx.storePath), "inspect", target, opts, ctx.workspaceDir),
    query: () => runViewVerb(store ?? openEngineStore(ctx.storePath), "query", target, opts, ctx.workspaceDir),
    emit: () => runEmitVerb(store ?? openEngineStore(ctx.storePath), target, emitPayload, ctx, opts),
    verify: () =>
      runVerifyVerb(store ?? openEngineStore(ctx.storePath), ctx, {
        ...opts,
        sliceCell: opts.sliceCell ?? (target.length > 0 ? target : undefined),
      }),
    apply: () => runApplyVerb(store ?? openEngineStore(ctx.storePath), ctx, null, opts),
    permit: () => runPermitVerb(store ?? openEngineStore(ctx.storePath), ctx, PERMIT_SUBS[target] ?? "list", arg2, opts),
    data: () => runDataVerb(store ?? openEngineStore(ctx.storePath), DATA_SUBS[target] ?? "backup", arg2, opts),
  };
}

export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand): Promise<VerbResult> {
  const opts = parsed.options;
  const permitToken = ctx.permitToken ?? opts.permit;
  if (RPC_FORWARDED.includes(parsed.verb) && ctx.endpoint !== undefined) {
    const remote = await invokeRpcVerb(ctx.endpoint, buildRpcFrame(parsed), permitToken);
    return {
      verb: parsed.verb,
      stateModified: remote.state_modified,
      data: narrowJcsRecordCore(remote.data),
      nextCommand: "capcli status",
    };
  }
  if (parsed.verb === "init" || parsed.verb === "mcp" || parsed.verb === "up") {
    return localVerbRoutes(null, { ...ctx, permitToken }, opts, parsed.positional)[parsed.verb]();
  }
  const store = openEngineStore(ctx.storePath);
  try {
    return await localVerbRoutes(store, { ...ctx, permitToken }, opts, parsed.positional)[parsed.verb]();
  } finally {
    store.close();
  }
}
