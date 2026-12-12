import { openEngineStore } from "@capcli/engine";
import { CapcliDomainError, EXIT_CODES, type ExitCode } from "@capcli/protocol";
import { ViewSigError } from "@dyffr/contracts";
import { resolveStateDirCore } from "./dyffr.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import { createCapcliTransportApp } from "./dyffr.wire";
import { extractCapcliShellArgsCore, parseVerbCommandCore, rejectBannedFlagsCore, resolveEffectiveTtyCore } from "./flags.core";
import { formatControlResultCore } from "./format.core";
import { fileExistsAdapter } from "./fs.adapter";
import { runCapcliMcpServer } from "./mcp.wire";
import { createRemoteTransportApp } from "./rpc.wire";
import {
  newTraceIdAdapter,
  readEnvMapAdapter,
  readEnvVarAdapter,
  readHostUidAdapter,
  registerCliEntrypointAdapter,
  serveDyffrCliAdapter,
  stringWidthAdapter,
  writeStderrPayloadAdapter,
  writeStdoutFrameAdapter,
} from "./stdio.adapter";
import type { CapcliVerb, CaughtFailure, SurfaceContext } from "./surface.types";
import { dispatchVerb } from "./verbs.wire";

const LIFECYCLE_VERBS: readonly CapcliVerb[] = ["init", "up", "down"];

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  try {
    rejectBannedFlagsCore(argv);
    const shell = extractCapcliShellArgsCore(argv);
    const env = readEnvMapAdapter();
    const permitToken = shell.permitToken ?? readEnvVarAdapter("CAPCLI_PERMIT");
    const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, "human", env);
    const endpoint = resolveEndpoint(ctx);
    if (shell.verb === "mcp") return await runMcpVerb(ctx, endpoint, permitToken);
    if (LIFECYCLE_VERBS.includes(shell.verb)) {
      const parsed = parseVerbCommandCore(argv);
      const result = await dispatchVerb({ ...ctx, endpoint, permitToken }, parsed);
      const isJson = shell.passthroughArgv.some((arg) => arg === "--format=json");
      writeStdoutFrameAdapter(isJson ? JSON.stringify(result.data) : formatControlResultCore(result, effectiveTty, stringWidthAdapter));
      return 0;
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
      const deps = transportDeps(ctx, store, endpoint, permitToken, shell.headers, ctx.isTty);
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
    if (error instanceof CapcliDomainError)
      return handleCliFailure({ kind: "capcli", diagnostic: error.diagnostic, exitCode: error.exitCode });
    if (error instanceof ViewSigError) return handleCliFailure({ kind: "viewsig", code: error.code, message: error.message });
    return handleCliFailure({ kind: "other", message: error instanceof Error ? error.message : String(error) });
  }
}

function resolveEndpoint(ctx: SurfaceContext): string | undefined {
  const sockPath = `${ctx.stateDir}/public/capcli.sock`;
  return ctx.endpoint ?? readEnvVarAdapter("CAPCLI_ENDPOINT") ?? (fileExistsAdapter(sockPath) ? sockPath : undefined);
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
    syncDb: {
      dbPath: `${ctx.workspaceDir}/.capcli/worktree/surface_sync.db`,
      hmacKeyPath: `${ctx.stateDir}/private/keys/dyffr_hmac.key`,
      protocolVer: 1,
      maxBaselinesPerScope: 8,
    },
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
    if (failure.diagnostic.code === "E_BANNED_FLAG") {
      writeStderrPayloadAdapter({
        code: failure.diagnostic.code,
        retryable: false,
        trace_id: traceId,
        hint: failure.diagnostic.remedy,
      });
      return EXIT_CODES.USAGE;
    }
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
