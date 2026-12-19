import { detectStoreIsolation, openEngineStore } from "@capcli/engine";
import { EXIT_CODES, type ExitCode, createCapcliError } from "@capcli/protocol";
import {
  type SurfaceContext,
  type VerbResult,
  assertTokenCage,
  buildParsedCommandFromTransport,
  buildSyncDbConfig,
  buildTransportDeps,
  createCapcliTransportApp,
  isAgentHarnessEnv,
  mapSurfaceFailure,
  newTraceId,
  openSyncCacheDb,
  pickJsonField,
  readEnvMap,
  readEnvVar,
  readHostUid,
  readOptionalTextFile,
  registerShutdownHook,
  resolveEffectiveTty,
  resolveSessionId,
  resolveStateDir,
  writeTextFile,
} from "@capcli/surface";
import { type TransportApp, encodeUtf8 } from "@dyffr/contracts";
import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
import type { ExtractedShellArgs } from "./cli.types";
import { extractCapcliShellArgsCore, parseMcpHttpAddrCore, rejectBannedFlagsCore } from "./flags.core";
import { formatControlResultCore, formatSurfaceResultCore } from "./format.core";
import { dispatchVerb, runUpCommand } from "./lifecycle.wire";
import { probeUnixSocketAdapter } from "./rpc-client.adapter";
import { createRemoteTransportApp, resolveRpcEndpoint } from "./rpc-client.wire";
import {
  registerCliEntrypointAdapter,
  serveDyffrCliAdapter,
  serveMcpAdapter,
  serveMcpHttpAdapter,
  stringWidthAdapter,
  writeStderrPayloadAdapter,
  writeStdoutFrameAdapter,
} from "./stdio.adapter";

export function runCapcliMcpServer(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  return serveMcpAdapter(app, options);
}

const renderCliText = (result: VerbResult, isTty: boolean): string => formatSurfaceResultCore(result, isTty, stringWidthAdapter);
const onCliWatchTick = (result: VerbResult): void => writeStdoutFrameAdapter(formatSurfaceResultCore(result, true, stringWidthAdapter));

function readOptionalRootKey(stateDir: string): string | undefined {
  const raw = readOptionalTextFile(`${stateDir}/private/keys/root.key`)?.trim();
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

async function runLifecycleCli(
  shell: ExtractedShellArgs,
  ctx: SurfaceContext,
  effectiveTty: boolean,
  headers: Readonly<Record<string, string>>,
): Promise<ExitCode> {
  const parsed = buildParsedCommandFromTransport(shell.verb, {
    command: shell.verb,
    args: shell.wireArgs,
    headers,
    traceId: newTraceId(),
    sync: { format: shell.format },
  });
  const result =
    parsed.verb === "up"
      ? await runUpCommand({ ...ctx, isTty: effectiveTty }, parsed.options, shell.format)
      : await dispatchVerb(ctx, parsed);
  const picked = parsed.options.pick !== undefined ? { picked: pickJsonField(result.data, parsed.options.pick) } : result.data;
  const jsonText = JSON.stringify(picked);
  if (parsed.options.out !== undefined) writeTextFile(parsed.options.out, jsonText);
  if (!parsed.options.quiet) {
    const isJson = shell.format === "json";
    if (isJson && parsed.options.out === undefined) assertTokenCage("json", encodeUtf8(jsonText).byteLength);
    writeStdoutFrameAdapter(
      isJson
        ? jsonText
        : formatControlResultCore({ ...result, data: picked }, effectiveTty && parsed.options.noColor !== true, stringWidthAdapter),
    );
  }
  return EXIT_CODES.OK;
}

async function dispatchCliCommand(
  shell: ExtractedShellArgs,
  ctx: SurfaceContext,
  effectiveHeaders: Readonly<Record<string, string>>,
  effectiveTty: boolean,
  permitToken: string | undefined,
): Promise<ExitCode> {
  if (shell.verb === "init" || shell.verb === "up") {
    return runLifecycleCli(shell, { ...ctx, permitToken }, effectiveTty, effectiveHeaders);
  }
  const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
  const endpoint = await resolveActiveEndpoint(ctx, envName);
  const mcpAddr = typeof shell.wireArgs["mcp_addr"] === "string" ? shell.wireArgs["mcp_addr"] : undefined;
  if (shell.verb === "down") {
    return runLifecycleCli(shell, { ...ctx, endpoint, permitToken }, effectiveTty, effectiveHeaders);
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
    const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
    try {
      return await serveDyffrCliAdapter(
        createCapcliTransportApp(
          buildTransportDeps(
            store,
            syncDbHandle,
            { ...ctx, endpoint, permitToken, onWatchTick: onCliWatchTick },
            effectiveHeaders,
            effectiveTty,
            false,
            renderCliText,
          ),
        ),
        {
          argv: shell.passthroughArgv,
          isTty: effectiveTty,
          authHeader: permitToken,
          headers: effectiveHeaders,
        },
      );
    } finally {
      syncDbHandle.close();
    }
  } finally {
    store.close();
  }
}

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  try {
    rejectBannedFlagsCore(argv);
    const shell = extractCapcliShellArgsCore(argv);
    if (shell.wireArgs["help"] === true) {
      writeStdoutFrameAdapter(JSON.stringify({ verb: shell.verb, help: true }));
      return EXIT_CODES.OK;
    }
    const env = readEnvMap();
    const permitToken =
      shell.permitToken ??
      ctx.permitToken ??
      readEnvVar("CAPCLI_PERMIT") ??
      (isAgentHarnessEnv(env) ? undefined : readOptionalRootKey(ctx.stateDir));
    const sessionId = resolveSessionId(
      shell.headers["x-capcli-session"] ?? (typeof shell.wireArgs["session"] === "string" ? shell.wireArgs["session"] : undefined),
      env,
    );
    const effectiveTty = resolveEffectiveTty(ctx.isTty, "human", env);
    const effectiveHeaders: Readonly<Record<string, string>> = {
      ...shell.headers,
      "x-capcli-tty": effectiveTty ? "1" : "0",
      ...(sessionId !== undefined && shell.headers["x-capcli-session"] === undefined ? { "x-capcli-session": sessionId } : {}),
    };
    return await dispatchCliCommand(shell, ctx, effectiveHeaders, effectiveTty, permitToken);
  } catch (error) {
    return handleCliFailure(error);
  }
}

async function resolveActiveEndpoint(ctx: SurfaceContext, envName?: string): Promise<string | undefined> {
  if (ctx.endpoint !== undefined) return ctx.endpoint;
  const configured = resolveRpcEndpoint(ctx.stateDir, undefined, ctx.workspaceDir, envName);
  if (configured.startsWith("http://") || configured.startsWith("https://") || configured.startsWith("ssh://")) return configured;
  return (await probeUnixSocketAdapter(configured)) ? configured : undefined;
}

async function serveMcpHttpUntilStopped(app: TransportApp, mcpAddr: string): Promise<void> {
  const handle = await serveMcpHttpAdapter(app, parseMcpHttpAddrCore(mcpAddr));
  let resolveStopped: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  const detach = registerShutdownHook(async () => {
    await handle.stop();
    resolveStopped();
  });
  try {
    await stopped;
  } finally {
    detach();
  }
}

async function runMcpVerb(
  ctx: SurfaceContext,
  endpoint: string | undefined,
  permitToken: string | undefined,
  mcpAddr?: string,
): Promise<ExitCode> {
  if (endpoint !== undefined) {
    const app = createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir);
    await (mcpAddr !== undefined ? serveMcpHttpUntilStopped(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
    return EXIT_CODES.OK;
  }
  const store = openEngineStore(ctx.storePath);
  try {
    const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
    try {
      const app = createCapcliTransportApp(
        buildTransportDeps(store, syncDbHandle, { ...ctx, endpoint, permitToken }, {}, false, false, renderCliText),
      );
      await (mcpAddr !== undefined ? serveMcpHttpUntilStopped(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
      return EXIT_CODES.OK;
    } finally {
      syncDbHandle.close();
    }
  } finally {
    store.close();
  }
}

function handleCliFailure(error: unknown): ExitCode {
  const mapped = mapSurfaceFailure(error, newTraceId());
  if (mapped.frame !== undefined && mapped.frame.text.length > 0) writeStdoutFrameAdapter(mapped.frame.text);
  if (mapped.error !== undefined) writeStderrPayloadAdapter(mapped.error);
  return mapped.exitCode;
}

registerCliEntrypointAdapter((argv, env, isTty) => {
  const stateDir = resolveStateDir(env["CAPCLI_STATE_DIR"], ".");
  return runCliMain(argv, {
    workspaceDir: ".",
    stateDir,
    storePath: `${stateDir}/private/capcli.db`,
    isTty,
    hostUid: readHostUid(),
  });
});
