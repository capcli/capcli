import { openEngineStore } from "@capcli/engine";
import type { ExitCode } from "@capcli/protocol";
import { resolveStateDirCore } from "./dyffr.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import { createCapcliTransportApp } from "./dyffr.wire";
import { extractCapcliShellArgsCore, parseVerbCommandCore, rejectBannedFlagsCore, resolveEffectiveTtyCore } from "./flags.core";
import { formatControlResultCore, formatFailureFooterCore } from "./format.core";
import { fileExistsAdapter } from "./fs.adapter";
import { runCapcliMcpServer } from "./mcp.wire";
import {
  newTraceIdAdapter,
  readEnvMapAdapter,
  readEnvVarAdapter,
  readHostUidAdapter,
  registerCliEntrypointAdapter,
  serveDyffrCliAdapter,
  stringWidthAdapter,
  tryCatchAsyncAdapter,
  writeStderrPayloadAdapter,
  writeStdoutFrameAdapter,
} from "./stdio.adapter";
import type { CapcliVerb, CaughtFailure, SurfaceContext } from "./surface.types";
import { dispatchVerb } from "./verbs.wire";

const LIFECYCLE_VERBS: readonly CapcliVerb[] = ["init", "up", "down"];

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  return tryCatchAsyncAdapter(async () => {
    rejectBannedFlagsCore(argv);
    const shell = extractCapcliShellArgsCore(argv);
    const env = readEnvMapAdapter();
    const permitToken = shell.permitToken ?? readEnvVarAdapter("CAPCLI_PERMIT");
    const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, "human", env);
    const endpoint = resolveEndpoint(ctx);
    if (shell.verb === "mcp") return await runMcpVerb(ctx, endpoint);
    if (LIFECYCLE_VERBS.includes(shell.verb)) {
      const result = await dispatchVerb({ ...ctx, endpoint, permitToken }, parseVerbCommandCore(argv));
      writeStdoutFrameAdapter(formatControlResultCore(result, effectiveTty, stringWidthAdapter));
      return 0;
    }
    const store = openEngineStore(ctx.storePath);
    try {
      const deps = transportDeps(ctx, store, endpoint, permitToken, shell.headers);
      return await serveDyffrCliAdapter(createCapcliTransportApp(deps), {
        argv: shell.passthroughArgv,
        isTty: effectiveTty,
        authHeader: permitToken,
        headers: shell.headers,
      });
    } finally {
      store.close();
    }
  }, handleCliFailure);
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
    syncDb: {
      dbPath: `${ctx.stateDir}/private/surface_sync.db`,
      hmacKeyPath: `${ctx.stateDir}/private/keys/dyffr_hmac.key`,
      protocolVer: 1,
      maxBaselinesPerScope: 8,
    },
  };
}

async function runMcpVerb(ctx: SurfaceContext, endpoint: string | undefined): Promise<ExitCode> {
  const store = openEngineStore(ctx.storePath);
  try {
    const app = createCapcliTransportApp(transportDeps(ctx, store, endpoint, readEnvVarAdapter("CAPCLI_PERMIT"), {}));
    await runCapcliMcpServer(app, { transport: "stdio" });
    return 0;
  } finally {
    store.close();
  }
}

function handleCliFailure(failure: CaughtFailure): ExitCode {
  const traceId = newTraceIdAdapter();
  if (failure.kind === "capcli") {
    writeStdoutFrameAdapter(formatFailureFooterCore(failure.diagnostic.code, failure.diagnostic.remedy));
    writeStderrPayloadAdapter({
      code: failure.diagnostic.code,
      retryable: false,
      trace_id: traceId,
      hint: failure.diagnostic.remedy,
    });
    return failure.exitCode;
  }
  if (failure.kind === "viewsig") {
    writeStdoutFrameAdapter(formatFailureFooterCore(failure.code, failure.message));
    writeStderrPayloadAdapter({ code: failure.code, retryable: true, trace_id: traceId, hint: failure.message });
    return 4;
  }
  writeStdoutFrameAdapter(formatFailureFooterCore("E_IO_UPSTREAM", failure.message));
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
