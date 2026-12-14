import { openEngineStore } from "@capcli/engine";
import { type ExitCode, LIFECYCLE_VERBS } from "@capcli/protocol";
import type { TransportApp } from "@dyffr/contracts";
import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
import { buildSyncDbConfigCore, resolveStateDirCore } from "./dyffr.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import { createCapcliTransportApp } from "./dyffr.wire";
import { extractCapcliShellArgsCore, rejectBannedFlagsCore, resolveEffectiveTtyCore } from "./flags.core";
import { formatControlResultCore, pickJsonFieldCore } from "./format.core";
import { writeBinaryFileAdapter } from "./fs.adapter";
import { probeUnixSocketAdapter } from "./rpc.adapter";
import { createRemoteTransportApp, resolveRpcEndpoint } from "./rpc.wire";
import {
  newTraceIdAdapter,
  readEnvMapAdapter,
  readEnvVarAdapter,
  readHostUidAdapter,
  registerCliEntrypointAdapter,
  serveDyffrCliAdapter,
  serveMcpAdapter,
  stringWidthAdapter,
  toCaughtFailureAdapter,
  writeStderrPayloadAdapter,
  writeStdoutFrameAdapter,
} from "./stdio.adapter";
import type { CaughtFailure, ExtractedShellArgs, SurfaceContext } from "./surface.types";
import { dispatchVerb } from "./verbs.wire";

export function runCapcliMcpServer(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  return serveMcpAdapter(app, options);
}

async function runLifecycleCli(shell: ExtractedShellArgs, ctx: SurfaceContext, effectiveTty: boolean): Promise<ExitCode> {
  const parsed = buildParsedCommandFromTransportCore(shell.verb, {
    command: shell.verb,
    args: shell.wireArgs,
    headers: shell.headers,
    traceId: "",
    sync: shell.syncFlags,
  });
  if (parsed.options.help) {
    writeStdoutFrameAdapter(JSON.stringify({ verb: parsed.verb, help: true }));
    return 0;
  }
  const result = await dispatchVerb(ctx, parsed);
  const picked = parsed.options.pick !== undefined ? { picked: pickJsonFieldCore(result.data, parsed.options.pick) } : result.data;
  if (parsed.options.out !== undefined) writeBinaryFileAdapter(parsed.options.out, new TextEncoder().encode(JSON.stringify(picked)));
  if (!parsed.options.quiet) {
    const isJson = shell.syncFlags.format === "json";
    writeStdoutFrameAdapter(
      isJson ? JSON.stringify(picked) : formatControlResultCore({ ...result, data: picked }, effectiveTty, stringWidthAdapter),
    );
  }
  return 0;
}

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  try {
    rejectBannedFlagsCore(argv);
    const shell = extractCapcliShellArgsCore(argv);
    const env = readEnvMapAdapter();
    const permitToken = shell.permitToken ?? readEnvVarAdapter("CAPCLI_PERMIT");
    const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, "human", env);
    const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
    const endpoint = await resolveActiveEndpoint(ctx, envName);
    if (shell.verb === "mcp") return await runMcpVerb(ctx, endpoint, permitToken);
    if (LIFECYCLE_VERBS.some((v) => v === shell.verb)) {
      return await runLifecycleCli(shell, { ...ctx, endpoint, permitToken }, effectiveTty);
    }
    if (endpoint !== undefined) {
      const remoteApp = createRemoteTransportApp(endpoint, permitToken);
      return await serveDyffrCliAdapter(remoteApp, {
        argv: shell.passthroughArgv,
        isTty: effectiveTty,
        authHeader: permitToken,
        headers: shell.headers,
      });
    }
    const store = openEngineStore(ctx.storePath);
    try {
      const deps = transportDeps(ctx, store, endpoint, permitToken, shell.headers, effectiveTty);
      return await serveDyffrCliAdapter(createCapcliTransportApp(deps, dispatchVerb), {
        argv: shell.passthroughArgv,
        isTty: effectiveTty,
        authHeader: permitToken,
        headers: shell.headers,
      });
    } finally {
      store.close();
    }
  } catch (error) {
    return handleCliFailure(toCaughtFailureAdapter(error));
  }
}

async function resolveActiveEndpoint(ctx: SurfaceContext, envName?: string): Promise<string | undefined> {
  if (ctx.endpoint !== undefined) return ctx.endpoint;
  const configured = resolveRpcEndpoint(ctx.stateDir, undefined, ctx.workspaceDir, envName);
  const sockPath = `${ctx.stateDir}/public/capcli.sock`;
  return configured !== sockPath || (await probeUnixSocketAdapter(sockPath)) ? configured : undefined;
}

function transportDeps(
  ctx: SurfaceContext,
  store: ReturnType<typeof openEngineStore>,
  endpoint: string | undefined,
  permitToken: string | undefined,
  headers: Readonly<Record<string, string>>,
  isTty: boolean,
): CapcliTransportDeps {
  return {
    store,
    workspaceDir: ctx.workspaceDir,
    stateDir: ctx.stateDir,
    endpoint,
    permitToken,
    peerUid: ctx.peerUid,
    hostUid: ctx.hostUid,
    headers,
    isTty,
    syncDb: buildSyncDbConfigCore(ctx.workspaceDir, ctx.stateDir),
  };
}

async function runMcpVerb(ctx: SurfaceContext, endpoint: string | undefined, permitToken: string | undefined): Promise<ExitCode> {
  if (endpoint !== undefined) {
    await runCapcliMcpServer(createRemoteTransportApp(endpoint, permitToken), { transport: "stdio" });
    return 0;
  }
  const store = openEngineStore(ctx.storePath);
  try {
    const app = createCapcliTransportApp(transportDeps(ctx, store, endpoint, permitToken, {}, false), dispatchVerb);
    await runCapcliMcpServer(app, { transport: "stdio" });
    return 0;
  } finally {
    store.close();
  }
}

function handleCliFailure(failure: CaughtFailure): ExitCode {
  const traceId = newTraceIdAdapter();
  if (failure.kind === "capcli") {
    writeStderrPayloadAdapter({
      code: failure.diagnostic.code,
      retryable: false,
      trace_id: traceId,
      hint: failure.diagnostic.remedy,
    });
    return failure.exitCode;
  }
  if (failure.kind === "viewsig") {
    writeStderrPayloadAdapter({ code: failure.code, retryable: true, trace_id: traceId, hint: failure.message });
    return 4;
  }
  writeStderrPayloadAdapter({ code: "E_IO_UPSTREAM", retryable: false, trace_id: traceId, hint: failure.message });
  return 1;
}

registerCliEntrypointAdapter((argv, env, isTty) => {
  const stateDir = resolveStateDirCore(env["CAPCLI_STATE_DIR"], ".");
  return runCliMain(argv, {
    workspaceDir: ".",
    stateDir,
    storePath: `${stateDir}/private/capcli.db`,
    outputFormat: "compact",
    isTty,
    hostUid: readHostUidAdapter(),
  });
});
