import { detectStoreIsolation, openEngineStore } from "@capcli/engine";
import { EXIT_CODES, type ExitCode, TRANSPORT_HEADERS, buildHelpText, createCapcliError, resolveCommandSpec } from "@capcli/protocol";
import {
  type SurfaceContext,
  type VerbResult,
  assertTokenCageCore,
  buildParsedCommandFromTransportCore,
  buildSyncDbConfigCore,
  buildTransportDeps,
  createCapcliTransportApp,
  isAgentHarnessEnvCore,
  mapSurfaceFailure,
  newTraceIdAdapter,
  openSyncCacheDb,
  pickJsonFieldCore,
  readEnvMapAdapter,
  readEnvVarAdapter,
  readHostUidAdapter,
  readOptionalTextFileAdapter,
  registerShutdownHookAdapter,
  resolveEffectiveTtyCore,
  resolveSessionIdCore,
  resolveStateDirCore,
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
  const raw = readOptionalTextFileAdapter(`${stateDir}/private/keys/root.key`)?.trim();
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
    const syncDbHandle = openSyncCacheDb(buildSyncDbConfigCore(ctx.stateDir));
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
  const parsed = buildParsedCommandFromTransportCore(shell.verb, {
    command: shell.verb,
    args: shell.wireArgs,
    headers,
    traceId: newTraceIdAdapter(),
    sync: { format: shell.format },
  });
  const result =
    parsed.verb === "up"
      ? await runUpCommand({ ...ctx, isTty: effectiveTty }, parsed.options, shell.format)
      : await dispatchVerb(ctx, parsed);
  const picked = parsed.options.pick !== undefined ? { picked: pickJsonFieldCore(result.data, parsed.options.pick) } : result.data;
  const jsonText = JSON.stringify(picked);
  if (parsed.options.out !== undefined) writeConfinedClientFileAdapter(parsed.options.out, encodeUtf8(jsonText), ctx.workspaceDir);
  // `up` prints its own ready frame from runUpCommand before the daemon blocks;
  // printing again here would duplicate it.
  if (!parsed.options.quiet && parsed.verb !== "up") {
    const isJson = shell.format === "json";
    if (isJson && parsed.options.out === undefined) assertTokenCageCore("json", encodeUtf8(jsonText).byteLength);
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
  explicitPermit: string | undefined,
  rootKeyPermit: string | undefined,
): Promise<ExitCode> {
  // The auto-loaded local root.key must NEVER travel to a remote endpoint: it is
  // only ever presented to the in-process local transport below.
  const localPermit = explicitPermit ?? rootKeyPermit;
  const remotePermit = explicitPermit;
  if (shell.verb === "init" || shell.verb === "up") {
    return runLifecycleCli(shell, { ...ctx, permitToken: localPermit }, effectiveTty, effectiveHeaders);
  }
  const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
  const endpoint = await resolveActiveEndpoint(ctx, envName);
  const mcpAddr = typeof shell.wireArgs["mcp_addr"] === "string" ? shell.wireArgs["mcp_addr"] : undefined;
  const localSock = `${ctx.stateDir}/public/capcli.sock`;
  const isRemoteEndpoint = endpoint !== undefined && endpoint !== localSock;
  if (shell.verb === "down") {
    return runLifecycleCli(
      shell,
      { ...ctx, endpoint, permitToken: isRemoteEndpoint ? remotePermit : localPermit },
      effectiveTty,
      effectiveHeaders,
    );
  }
  if (shell.verb === "mcp" && endpoint !== undefined) {
    return runMcpVerb(ctx, endpoint, isRemoteEndpoint ? remotePermit : localPermit, mcpAddr);
  }
  if (endpoint !== undefined) {
    return serveDyffrCliAdapter(createRemoteTransportApp(endpoint, remotePermit, ctx.workspaceDir), {
      argv: shell.passthroughArgv,
      isTty: effectiveTty,
      authHeader: remotePermit,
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
  if (shell.verb === "mcp") return runMcpVerb(ctx, undefined, localPermit, mcpAddr);
  return withLocalTransportApp(
    { ...ctx, endpoint, permitToken: localPermit, onWatchTick: onCliWatchTick },
    localPermit,
    effectiveHeaders,
    effectiveTty,
    (app) =>
      serveDyffrCliAdapter(app, {
        argv: shell.passthroughArgv,
        isTty: effectiveTty,
        authHeader: localPermit,
        headers: effectiveHeaders,
      }),
  );
}

const wantsHelp = (argv: readonly string[]): boolean => {
  if (argv.length === 0) return true;
  if (argv[0] === "help") return true;
  const end = argv.indexOf("--");
  const scanned = end === -1 ? argv : argv.slice(0, end);
  return scanned.some((t) => t === "--help" || t === "-h");
};

// Help is handled BEFORE rejectBannedFlagsCore so `capcli <verb> --help` always
// works and emits the real protocol help text, never a stub frame.
function emitHelpForVerb(argv: readonly string[]): ExitCode {
  const verbArg = argv[0];
  const verbSpec =
    verbArg !== undefined && verbArg !== "--help" && verbArg !== "-h" && verbArg !== "help" ? resolveCommandSpec(verbArg) : undefined;
  writeStdoutFrameAdapter(buildHelpText(verbSpec?.verb));
  return EXIT_CODES.OK;
}

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  try {
    if (wantsHelp(argv)) return emitHelpForVerb(argv);
    rejectBannedFlagsCore(argv);
    const shell = extractCapcliShellArgsCore(argv);
    const env = readEnvMapAdapter();
    const explicitPermit = shell.permitToken ?? ctx.permitToken ?? readEnvVarAdapter("CAPCLI_PERMIT");
    // The local root key is only auto-loaded for human TTY sessions and is
    // never sent to a remote endpoint (see dispatchCliCommand).
    const rootKeyPermit =
      explicitPermit === undefined && ctx.isTty && !isAgentHarnessEnvCore(env) ? readOptionalRootKey(ctx.stateDir) : undefined;
    const sessionId = resolveSessionIdCore(
      shell.headers[TRANSPORT_HEADERS.SESSION] ?? (typeof shell.wireArgs["session"] === "string" ? shell.wireArgs["session"] : undefined),
      env,
    );
    const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, "human", env);
    const effectiveHeaders: Readonly<Record<string, string>> = {
      ...shell.headers,
      [TRANSPORT_HEADERS.TTY]: effectiveTty ? "1" : "0",
      ...(sessionId !== undefined && shell.headers[TRANSPORT_HEADERS.SESSION] === undefined
        ? { [TRANSPORT_HEADERS.SESSION]: sessionId }
        : {}),
    };
    return await dispatchCliCommand(shell, ctx, effectiveHeaders, effectiveTty, explicitPermit, rootKeyPermit);
  } catch (error) {
    return handleCliFailure(error instanceof Error ? error : null);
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
  const detach = registerShutdownHookAdapter(async () => {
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
  const serve = (app: TransportApp): Promise<unknown> =>
    mcpAddr !== undefined ? serveMcpHttpUntilStopped(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" });
  if (endpoint !== undefined) {
    await serve(createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir));
  } else {
    // Keep store and syncDbHandle open for the entire lifetime of the MCP server.
    await withLocalTransportApp({ ...ctx, endpoint }, permitToken, {}, false, async (local) => {
      await serve(local);
    });
  }
  return EXIT_CODES.OK;
}

function handleCliFailure(error: Error | null): ExitCode {
  const mapped = mapSurfaceFailure(error instanceof Error ? error : null, newTraceIdAdapter());
  if (mapped.frame !== undefined && mapped.frame.text.length > 0) writeStdoutFrameAdapter(mapped.frame.text);
  if (mapped.error !== undefined) writeStderrPayloadAdapter(mapped.error);
  return mapped.exitCode;
}

registerCliEntrypointAdapter((argv, env, isTty) => {
  const workspaceDir = resolveWorkspaceDirAdapter();
  const stateDir = resolveStateDirCore(env["CAPCLI_STATE_DIR"], workspaceDir);
  return runCliMain(argv, {
    workspaceDir,
    stateDir,
    storePath: `${stateDir}/private/capcli.db`,
    isTty,
    hostUid: readHostUidAdapter(),
  });
});
