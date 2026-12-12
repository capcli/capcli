import type { ExitCode, Principal } from "@capcli/protocol";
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
    const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, resolveInitialPrincipal(env), env);
    if (shell.verb === "mcp") return await runMcpVerb(ctx);
    if (LIFECYCLE_VERBS.includes(shell.verb)) {
      const result = await dispatchVerb(ctx, parseVerbCommandCore(argv));
      writeStdoutFrameAdapter(formatControlResultCore(result, stringWidthAdapter));
      return 0;
    }
    return await serveDyffrCliAdapter(createCapcliTransportApp(transportDeps(ctx, shell, permitToken)), {
      argv: shell.passthroughArgv,
      isTty: effectiveTty,
      authHeader: permitToken,
      headers: shell.headers,
    });
  }, handleCliFailure);
}

function resolveInitialPrincipal(env: Readonly<Record<string, string | undefined>>): Principal {
  return env["CAPCLI_PRINCIPAL"] === "human" ? "human" : "agent";
}

function transportDeps(
  ctx: SurfaceContext,
  shell: ReturnType<typeof extractCapcliShellArgsCore>,
  permitToken: string | undefined,
): CapcliTransportDeps {
  const stateDir = readEnvVarAdapter("CAPCLI_STATE_DIR") ?? `${ctx.workspaceDir}/.capcli`;
  const sockPath = `${stateDir}/public/capcli.sock`;
  const envEndpoint = readEnvVarAdapter("CAPCLI_ENDPOINT");
  const endpoint = ctx.endpoint ?? envEndpoint ?? (fileExistsAdapter(sockPath) ? sockPath : undefined);
  return {
    store: { dbPath: ctx.storePath, close: () => undefined },
    workspaceDir: ctx.workspaceDir,
    endpoint,
    principal: resolveInitialPrincipal(readEnvMapAdapter()),
    permitToken,
    headers: shell.headers,
    syncDb: {
      dbPath: `${stateDir}/private/surface_sync.db`,
      hmacKeyPath: `${stateDir}/private/keys/dyffr_hmac.key`,
      protocolVer: 1,
      maxBaselinesPerScope: 8,
    },
  };
}

async function runMcpVerb(ctx: SurfaceContext): Promise<ExitCode> {
  const app = createCapcliTransportApp(mcpDeps(ctx));
  await runCapcliMcpServer(app, { transport: "stdio" });
  return 0;
}

function mcpDeps(ctx: SurfaceContext): CapcliTransportDeps {
  const stateDir = readEnvVarAdapter("CAPCLI_STATE_DIR") ?? `${ctx.workspaceDir}/.capcli`;
  return {
    store: { dbPath: ctx.storePath, close: () => undefined },
    workspaceDir: ctx.workspaceDir,
    endpoint: ctx.endpoint ?? readEnvVarAdapter("CAPCLI_ENDPOINT"),
    principal: "agent",
    permitToken: readEnvVarAdapter("CAPCLI_PERMIT"),
    headers: {},
    syncDb: {
      dbPath: `${stateDir}/private/surface_sync.db`,
      hmacKeyPath: `${stateDir}/private/keys/dyffr_hmac.key`,
      protocolVer: 1,
      maxBaselinesPerScope: 8,
    },
  };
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
  const stateDir = env["CAPCLI_STATE_DIR"] ?? ".capcli";
  return runCliMain(argv, { workspaceDir: ".", storePath: `${stateDir}/private/capcli.db`, outputFormat: "compact", isTty });
});
