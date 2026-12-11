import { type EngineStoreHandle, openEngineStore } from "@capcli/engine";
import { verifySystemArchive } from "@capcli/governance";
import type { JcsObject, JcsValue } from "@capcli/protocol";
import { runApplyVerb, runDataVerb, runEmitVerb, runPermitVerb } from "./actions.wire";
import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
import { runDownDaemon, runUpDaemon } from "./daemon.wire";
import { runInitVerb } from "./init.wire";
import { invokeRpcVerb } from "./rpc.wire";
import { verifySurfaceConformance } from "./surface-verify.wire";
import type {
  CapcliVerb,
  DaemonHandle,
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

const RPC_FORWARDED: ReadonlySet<CapcliVerb> = new Set([
  "status",
  "inspect",
  "query",
  "emit",
  "verify",
  "apply",
  "permit",
  "data",
  "down",
]);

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

function rpcDataObjectCore(value: JcsValue): JcsObject {
  const out: Record<string, JcsValue> = {};
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    for (const entry of Object.entries(value)) {
      out[entry[0]] = entry[1];
    }
  }
  return out;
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
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  target: string,
  arg2: string,
  emitPayload: string,
  permitToken: string | undefined,
): Readonly<Record<CapcliVerb, () => Promise<VerbResult> | VerbResult>> {
  return {
    init: () => runInitVerb(ctx.workspaceDir, opts),
    mcp: () => ({ verb: "mcp", stateModified: false, data: { serving: true }, nextCommand: "capcli status" }),
    up: async () => {
      const d = await runUpDaemon(openEngineStore(ctx.storePath), {
        env: opts.env ?? "dev",
        mirrorUri: opts.mirror,
        webhookAddr: "127.0.0.1:8080",
      });
      return { verb: "up", stateModified: false, data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr }, nextCommand: "capcli status" };
    },
    down: async () => {
      const handle: DaemonHandle = { rpcEndpoint: ctx.endpoint ?? "", webhookAddr: "", stop: () => Promise.resolve() };
      return runDownDaemon(openEngineStore(ctx.storePath), handle, opts.mirror);
    },
    status: () => runStatusVerb(openEngineStore(ctx.storePath), permitToken, opts),
    inspect: () => runViewVerb(openEngineStore(ctx.storePath), "inspect", target, opts),
    query: () => runViewVerb(openEngineStore(ctx.storePath), "query", target, opts),
    emit: () => runEmitVerb(openEngineStore(ctx.storePath), target, emitPayload, ctx, opts),
    verify: () => runVerifyVerb(openEngineStore(ctx.storePath), ctx, opts),
    apply: () => runApplyVerb(openEngineStore(ctx.storePath), null, opts),
    permit: () => runPermitVerb(openEngineStore(ctx.storePath), PERMIT_SUBS[target] ?? "list", arg2, opts),
    data: () => runDataVerb(openEngineStore(ctx.storePath), DATA_SUBS[target] ?? "backup", arg2, opts),
  };
}

export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand): Promise<VerbResult> {
  const opts = parsed.options;
  const target = parsed.positional[0] ?? "";
  const arg2 = parsed.positional[1] ?? "";
  const emitPayload = parsed.positional[1] ?? "{}";
  const permitToken = ctx.permitToken ?? opts.permit;
  if (RPC_FORWARDED.has(parsed.verb) && ctx.endpoint !== undefined) {
    const remote = await invokeRpcVerb(ctx.endpoint, buildRpcFrame(parsed), permitToken);
    return {
      verb: parsed.verb,
      stateModified: remote.state_modified,
      data: rpcDataObjectCore(remote.data),
      nextCommand: "capcli status",
    };
  }
  return localVerbRoutes(ctx, opts, target, arg2, emitPayload, permitToken)[parsed.verb]();
}
