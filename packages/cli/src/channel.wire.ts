import { detectStoreIsolation, openEngineStore } from "@capcli/engine";
import { EXIT_CODES, type ExitCode, LIFECYCLE_VERBS, createCapcliError } from "@capcli/protocol";
import type { TransportApp } from "@dyffr/contracts";
import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
import { runUpCommand } from "./daemon.wire";
import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
import { mapTransportFailureCore, resolveStateDirCore } from "./dyffr.core";
import { classifyErrorInstanceCore } from "./dyffr.core";
import { buildTransportDeps, createCapcliTransportApp } from "./dyffr.wire";
import { extractCapcliShellArgsCore, rejectBannedFlagsCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./flags.core";
import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
import { writeTextFileAdapter } from "./fs.adapter";
import { probeUnixSocketAdapter } from "./rpc.adapter";
import { createRemoteTransportApp, resolveRpcEndpoint } from "./rpc.wire";
import {
  extractErrorInfoAdapter,
  newTraceIdAdapter,
  readEnvMapAdapter,
  readEnvVarAdapter,
  readHostUidAdapter,
  registerCliEntrypointAdapter,
  serveDyffrCliAdapter,
  serveMcpAdapter,
  serveMcpHttpAdapter,
  stringWidthAdapter,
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
    sync: { format: shell.format },
  });
  if (parsed.options.help) {
    writeStdoutFrameAdapter(JSON.stringify({ verb: parsed.verb, help: true }));
    return EXIT_CODES.OK;
  }
  const result =
    parsed.verb === "up" ? await runUpCommand({ ...ctx, isTty: effectiveTty }, parsed.options) : await dispatchVerb(ctx, parsed);
  const picked = parsed.options.pick !== undefined ? { picked: pickJsonFieldCore(result.data, parsed.options.pick) } : result.data;
  const jsonText = JSON.stringify(picked);
  if (parsed.options.out !== undefined) writeTextFileAdapter(parsed.options.out, jsonText);
  if (!parsed.options.quiet) {
    const isJson = shell.format === "json";
    if (isJson && parsed.options.out === undefined) assertTokenCageCore("json", utf8ByteLenCore(jsonText));
    writeStdoutFrameAdapter(
      isJson
        ? jsonText
        : formatControlResultCore({ ...result, data: picked }, effectiveTty && parsed.options.noColor !== true, stringWidthAdapter),
    );
  }
  return EXIT_CODES.OK;
}

async function dispatchNonLifecycleCli(
  shell: ExtractedShellArgs,
  ctx: SurfaceContext,
  effectiveHeaders: Readonly<Record<string, string>>,
  effectiveTty: boolean,
  permitToken: string | undefined,
): Promise<ExitCode> {
  const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
  const endpoint = await resolveActiveEndpoint(ctx, envName);
  const mcpAddr = typeof shell.wireArgs["mcp_addr"] === "string" ? shell.wireArgs["mcp_addr"] : undefined;
  if (LIFECYCLE_VERBS.some((v) => v === shell.verb)) {
    return runLifecycleCli(shell, { ...ctx, endpoint, permitToken }, effectiveTty);
  }
  if (shell.verb === "mcp" && endpoint !== undefined) return runMcpVerb(ctx, endpoint, permitToken, mcpAddr);
  if (endpoint !== undefined) {
    return serveDyffrCliAdapter(createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir), {
      argv: shell.passthroughArgv,
      isTty: effectiveTty,
      authHeader: permitToken,
      headers: effectiveHeaders,
    });
  }
  if (detectStoreIsolation(ctx.storePath) === "host-confined" && shell.verb !== "verify") {
    throw createCapcliError(
      "E_NEEDS_INPUT",
      "daemon offline in host-confined mode; connect via CAPCLI_ENDPOINT or start capcli up",
      "caller",
      undefined,
      undefined,
      "capcli up",
    );
  }
  if (shell.verb === "mcp") return runMcpVerb(ctx, endpoint, permitToken, mcpAddr);
  const store = openEngineStore(ctx.storePath);
  try {
    return await serveDyffrCliAdapter(
      createCapcliTransportApp(buildTransportDeps(store, { ...ctx, endpoint, permitToken }, effectiveHeaders, effectiveTty)),
      {
        argv: shell.passthroughArgv,
        isTty: effectiveTty,
        authHeader: permitToken,
        headers: effectiveHeaders,
      },
    );
  } finally {
    store.close();
  }
}

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  try {
    rejectBannedFlagsCore(argv);
    const shell = extractCapcliShellArgsCore(argv);
    if (shell.wireArgs["help"] === true && LIFECYCLE_VERBS.every((v) => v !== shell.verb)) {
      writeStdoutFrameAdapter(JSON.stringify({ verb: shell.verb, help: true }));
      return EXIT_CODES.OK;
    }
    const env = readEnvMapAdapter();
    const permitToken = shell.permitToken ?? readEnvVarAdapter("CAPCLI_PERMIT");
    const sessionId = resolveSessionIdCore(
      shell.headers["x-capcli-session"] ?? (typeof shell.wireArgs["session"] === "string" ? shell.wireArgs["session"] : undefined),
      env,
    );
    const effectiveHeaders =
      sessionId !== undefined && shell.headers["x-capcli-session"] === undefined
        ? { ...shell.headers, "x-capcli-session": sessionId }
        : shell.headers;
    const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, "human", env);
    return await dispatchNonLifecycleCli(shell, ctx, effectiveHeaders, effectiveTty, permitToken);
  } catch (error) {
    const info = extractErrorInfoAdapter(error);
    return handleCliFailure(classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.viewSigCode));
  }
}

async function resolveActiveEndpoint(ctx: SurfaceContext, envName?: string): Promise<string | undefined> {
  if (ctx.endpoint !== undefined) return ctx.endpoint;
  const configured = resolveRpcEndpoint(ctx.stateDir, undefined, ctx.workspaceDir, envName);
  const sockPath = `${ctx.stateDir}/public/capcli.sock`;
  return configured !== sockPath || (await probeUnixSocketAdapter(sockPath)) ? configured : undefined;
}

async function runMcpVerb(
  ctx: SurfaceContext,
  endpoint: string | undefined,
  permitToken: string | undefined,
  mcpAddr?: string,
): Promise<ExitCode> {
  if (endpoint !== undefined) {
    const app = createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir);
    await (mcpAddr !== undefined ? serveMcpHttpAdapter(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
    return EXIT_CODES.OK;
  }
  const store = openEngineStore(ctx.storePath);
  try {
    const app = createCapcliTransportApp(buildTransportDeps(store, { ...ctx, endpoint, permitToken }, {}, false));
    await (mcpAddr !== undefined ? serveMcpHttpAdapter(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
    return EXIT_CODES.OK;
  } finally {
    store.close();
  }
}

function handleCliFailure(failure: CaughtFailure): ExitCode {
  const mapped = mapTransportFailureCore(failure, newTraceIdAdapter());
  if (mapped.frame !== undefined && mapped.frame.text.length > 0) writeStdoutFrameAdapter(mapped.frame.text);
  if (mapped.error !== undefined) writeStderrPayloadAdapter(mapped.error);
  return mapped.exitCode;
}

registerCliEntrypointAdapter((argv, env, isTty) => {
  const stateDir = resolveStateDirCore(env["CAPCLI_STATE_DIR"], ".");
  return runCliMain(argv, {
    workspaceDir: ".",
    stateDir,
    storePath: `${stateDir}/private/capcli.db`,
    isTty,
    hostUid: readHostUidAdapter(),
  });
});
