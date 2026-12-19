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
} from "@capcli/surface";
import { type TransportApp, encodeUtf8 } from "@dyffr/contracts";
import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
import type { ExtractedShellArgs } from "./cli.types";
import { extractCapcliShellArgsCore, parseMcpHttpAddrCore, rejectBannedFlagsCore } from "./flags.core";
import { formatControlResultCore, formatSurfaceResultCore } from "./format.core";
import { dispatchVerb, runUpCommand } from "./lifecycle.wire";
import { probeUnixSocketAdapter, writeConfinedClientFileAdapter } from "./rpc-client.adapter";
import { createRemoteTransportApp, resolveRpcEndpoint } from "./rpc-client.wire";
import {
  registerCliEntrypointAdapter,
  resolveWorkspaceDirAdapter,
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

async function withLocalTransportApp<T>(
  ctx: SurfaceContext,
  permitToken: string | undefined,
  headers: Readonly<Record<string, string>>,
  isTty: boolean,
  fn: (app: TransportApp) => Promise<T>,
): Promise<T> {
  const store = openEngineStore(ctx.storePath);
  try {
    const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
    try {
      return await fn(
        createCapcliTransportApp(buildTransportDeps(store, syncDbHandle, { ...ctx, permitToken }, headers, isTty, false, renderCliText)),
      );
    } finally {
      syncDbHandle.close();
    }
  } finally {
    store.close();
  }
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
  if (parsed.options.out !== undefined) writeConfinedClientFileAdapter(parsed.options.out, encodeUtf8(jsonText));
  if (!parsed.options.quiet && !(parsed.verb === "up" && shell.format === "json")) {
    const isJson = shell.format === "json";
    if (isJson && parsed.options.out === undefined) assertTokenCage("json", encodeUtf8(jsonText).byteLength);
    const humanTty = effectiveTty && shell.format !== "compact" && parsed.options.noColor !== true;
    writeStdoutFrameAdapter(isJson ? jsonText : formatControlResultCore({ ...result, data: picked }, humanTty, stringWidthAdapter));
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
  return withLocalTransportApp({ ...ctx, endpoint, onWatchTick: onCliWatchTick }, permitToken, effectiveHeaders, effectiveTty, (app) =>
    serveDyffrCliAdapter(app, {
      argv: shell.passthroughArgv,
      isTty: effectiveTty,
      authHeader: permitToken,
      headers: effectiveHeaders,
    }),
  );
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
      (ctx.isTty && !isAgentHarnessEnv(env) ? readOptionalRootKey(ctx.stateDir) : undefined);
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
  if (configured.startsWith("http://") || configured.startsWith("https://")) return configured;
  return (await probeUnixSocketAdapter(configured)) ? configured : undefined;
}

async function serveMcpHttpUntilStopped(app: TransportApp, mcpAddr: string): Promise<void> {
  const handle = await serveMcpHttpAdapter(app, parseMcpHttpAddrCore(mcpAddr));
  let resolveStopped: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  const detach = registerShutdownHook(async () => {
    try {
      await handle.stop();
    } finally {
      resolveStopped();
    }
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
  await withLocalTransportApp({ ...ctx, endpoint }, permitToken, {}, false, async (app) => {
    await (mcpAddr !== undefined ? serveMcpHttpUntilStopped(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
  });
  return EXIT_CODES.OK;
}

function handleCliFailure(error: unknown): ExitCode {
  const mapped = mapSurfaceFailure(error, newTraceId());
  if (mapped.frame !== undefined && mapped.frame.text.length > 0) writeStdoutFrameAdapter(mapped.frame.text);
  if (mapped.error !== undefined) writeStderrPayloadAdapter(mapped.error);
  return mapped.exitCode;
}

registerCliEntrypointAdapter((argv, env, isTty) => {
  const workspaceDir = resolveWorkspaceDirAdapter();
  const stateDir = resolveStateDir(env["CAPCLI_STATE_DIR"], workspaceDir);
  return runCliMain(argv, {
    workspaceDir,
    stateDir,
    storePath: `${stateDir}/private/capcli.db`,
    isTty,
    hostUid: readHostUid(),
  });
});
