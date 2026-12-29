import {
  type ShellInvocation,
  buildCliHelpText,
  createRemoteTransportApp,
  emitControlResult,
  formatSurfaceResult,
  invokeRpcControlVerb,
  normalizeBindAddr,
  normalizeRpcAddr,
  parseMcpHttpAddr,
  resolveInlineJsonArg,
  resolveRpcEndpoint,
  resolveShellHeaders,
  rpcTlsOptionsFromWire,
  runMcpWithApp,
  runShellMain,
  serveTransportForShell,
  writePrimaryFrame,
} from "@capcli/client";
import {
  CapcliDomainError,
  DiagCode,
  EXIT_CODES,
  type ExitCode,
  FROZEN_LIMITS,
  createCapcliError,
  isAgentHarnessEnv,
  resolveEffectiveTty,
  sameSocketEndpoint,
  socketEndpointPath,
  validateUpTls,
  wireStr,
} from "@capcli/protocol";
import {
  acquireExclusiveFileLock,
  newTraceId,
  pathExists,
  probeUnixSocket,
  readEnvMap,
  readEnvVar,
  readOptionalTextFile,
  resolve,
  stringWidth,
} from "@capcli/runtime";
import {
  type SurfaceContext,
  type UpBindPlan,
  type VerbResult,
  assertCliEnvReady,
  assertOfflineDispatchAllowed,
  buildParsedCommandFromTransport,
  dispatchVerb,
  resolveWorkspaceMirror,
  runUpCommand,
  withLocalTransportApp,
} from "@capcli/surface";

const onCliWatchTick = (result: VerbResult): void => writePrimaryFrame(formatSurfaceResult(result, true, stringWidth));
const readOptionalRootKey = (stateDir: string): string | undefined => {
  const raw = readOptionalTextFile(`${stateDir}/private/keys/root.key`)?.trim();
  return raw !== undefined && raw.length > 0 ? raw : undefined;
};

const renderSurfaceText = (result: VerbResult, isTty: boolean): string => formatSurfaceResult(result, isTty, stringWidth);

async function runMcpVerb(
  ctx: SurfaceContext,
  endpoint: string | undefined,
  permitToken: string | undefined,
  mcpAddr?: string,
): Promise<ExitCode> {
  if (mcpAddr !== undefined) parseMcpHttpAddr(mcpAddr);
  if (endpoint !== undefined) await runMcpWithApp(createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir), mcpAddr, permitToken);
  else
    await withLocalTransportApp(
      { ...ctx, endpoint },
      { permitToken, headers: {}, isTty: false, renderText: renderSurfaceText },
      async (local) => {
        await runMcpWithApp(local, mcpAddr, permitToken);
      },
    );
  return EXIT_CODES.OK;
}

const resolveUpBind = (shell: ShellInvocation, tlsOpts: ReturnType<typeof rpcTlsOptionsFromWire>): UpBindPlan => {
  const rawRpcAddr = wireStr(shell.wireArgs, "rpc_addr");
  const rpcAddr =
    rawRpcAddr !== undefined
      ? normalizeRpcAddr(rawRpcAddr, rawRpcAddr.startsWith("https://") && tlsOpts?.cert !== undefined ? "init" : "up")
      : undefined;
  validateUpTls({
    ...(rpcAddr !== undefined ? { rpc_addr: rpcAddr } : {}),
    ...(tlsOpts?.cert !== undefined ? { rpc_tls_cert: tlsOpts.cert } : {}),
    ...(tlsOpts?.key !== undefined ? { rpc_tls_key: tlsOpts.key } : {}),
    ...(tlsOpts?.ca !== undefined ? { rpc_tls_ca: tlsOpts.ca } : {}),
    ...(tlsOpts?.allowPlaintextNonLoopback !== undefined ? { rpc_allow_plaintext_nonloopback: tlsOpts.allowPlaintextNonLoopback } : {}),
  });
  return {
    webhookAddr: normalizeBindAddr("--webhook-addr", wireStr(shell.wireArgs, "webhook_addr") ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR),
    rpcAddr,
    tls: tlsOpts?.cert !== undefined && tlsOpts.key !== undefined ? { cert: tlsOpts.cert, key: tlsOpts.key, ca: tlsOpts.ca } : undefined,
    allowPlaintextNonLoopback: tlsOpts?.allowPlaintextNonLoopback,
  };
};

async function runLifecycleCli(
  shell: ShellInvocation,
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
  const rpc = { invokeControlVerb: invokeRpcControlVerb };
  const result =
    parsed.verb === "up"
      ? await runUpCommand(
          { ...ctx, isTty: effectiveTty },
          parsed.options,
          shell.format,
          resolveUpBind(shell, rpcTlsOptionsFromWire(shell.wireArgs)),
          {
            render: renderSurfaceText,
            writeLine: writePrimaryFrame,
          },
        )
      : await dispatchVerb(ctx, parsed, rpc);
  return emitControlResult(result, { shell, workspaceDir: ctx.workspaceDir, effectiveTty, suppress: parsed.verb === "up" });
}

const daemonLockHeld = (stateDir: string, endpoint: string): boolean => {
  const lockPath = `${stateDir}/private/capcli.lock`;
  if (!pathExists(lockPath)) return false;
  try {
    acquireExclusiveFileLock(lockPath).release();
    return false;
  } catch (err) {
    if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_TXN_TIMEOUT) return true;
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `daemon endpoint ${endpoint} is unreachable and lock ${lockPath} cannot be probed (${err instanceof Error ? err.message : String(err)}); refusing offline dispatch against a possibly live daemon; retry or run capcli down`,
      culprit: "engine",
      retryable: true,
    });
  }
};

async function resolveActiveEndpoint(
  ctx: SurfaceContext,
  envName?: string,
  explicitEndpoint?: string,
  verb?: string,
): Promise<string | undefined> {
  if (explicitEndpoint !== undefined && explicitEndpoint.length > 0) return normalizeRpcAddr(explicitEndpoint, "init");
  if (ctx.endpoint !== undefined) return normalizeRpcAddr(ctx.endpoint, "init");
  const configured = resolveRpcEndpoint(ctx.stateDir, undefined, ctx.workspaceDir, envName);
  const socketPath = socketEndpointPath(configured);
  if (socketPath === undefined) return configured;
  let reachable = false;
  let probeFailure: string | undefined;
  try {
    reachable = await probeUnixSocket(socketPath);
  } catch (err) {
    probeFailure = err instanceof Error ? err.message : String(err);
  }
  if (reachable) return configured;
  if (verb === "status") return undefined;
  if (!daemonLockHeld(ctx.stateDir, configured)) return undefined;
  throw createCapcliError({
    code: DiagCode.E_IO_UPSTREAM,
    remedy: `daemon lock ${ctx.stateDir}/private/capcli.lock is held but daemon endpoint ${configured} did not answer${probeFailure !== undefined ? ` (${probeFailure})` : ""}; refusing offline dispatch against a live daemon; retry, or run capcli down and then capcli up`,
    culprit: "engine",
    retryable: true,
    nextCommand: "capcli down",
  });
}

interface CliDispatchContext {
  readonly ctx: SurfaceContext;
  readonly headers: Readonly<Record<string, string>>;
  readonly effectiveTty: boolean;
}

async function runOfflineCli(
  input: CliDispatchContext & {
    readonly shell: ShellInvocation;
    readonly localPermit: string | undefined;
    readonly mcpAddr: string | undefined;
  },
): Promise<ExitCode> {
  const { shell, ctx, headers, effectiveTty, localPermit, mcpAddr } = input;
  assertOfflineDispatchAllowed(ctx.storePath, shell.verb);
  if (shell.verb === "mcp") return runMcpVerb(ctx, undefined, localPermit, mcpAddr);
  return withLocalTransportApp(
    { ...ctx, endpoint: undefined, permitToken: localPermit, onWatchTick: onCliWatchTick },
    { permitToken: localPermit, headers, isTty: effectiveTty, readonlyStore: shell.verb === "status" },
    (app) => serveTransportForShell(app, shell, effectiveTty, localPermit, headers),
  );
}

async function dispatchCliCommand(
  input: CliDispatchContext & {
    readonly rawShell: ShellInvocation;
    readonly explicitPermit: string | undefined;
    readonly rootKeyPermit: string | undefined;
  },
): Promise<ExitCode> {
  const { rawShell, ctx, headers, effectiveTty, explicitPermit, rootKeyPermit } = input;
  assertCliEnvReady();
  resolveWorkspaceMirror(ctx.workspaceDir, wireStr(rawShell.wireArgs, "mirror"));
  const shell = resolveInlineJsonArg(rawShell, ctx.workspaceDir);
  const localPermit = explicitPermit ?? rootKeyPermit;
  if (shell.verb === "init" || shell.verb === "up")
    return runLifecycleCli(shell, { ...ctx, permitToken: localPermit }, effectiveTty, headers);
  const envName = wireStr(shell.wireArgs, "env");
  const endpoint = await resolveActiveEndpoint(ctx, envName, wireStr(shell.wireArgs, "rpc_addr"), shell.verb);
  const mcpAddr = wireStr(shell.wireArgs, "mcp_addr");
  const permitForEndpoint =
    endpoint !== undefined && !sameSocketEndpoint(endpoint, `${ctx.stateDir}/public/capcli.sock`) ? explicitPermit : localPermit;
  if (shell.verb === "down") return runLifecycleCli(shell, { ...ctx, endpoint, permitToken: permitForEndpoint }, effectiveTty, headers);
  if (shell.verb === "mcp" && endpoint !== undefined) return runMcpVerb(ctx, endpoint, permitForEndpoint, mcpAddr);
  if (endpoint !== undefined)
    return serveTransportForShell(
      createRemoteTransportApp(endpoint, explicitPermit, ctx.workspaceDir),
      shell,
      effectiveTty,
      explicitPermit,
      headers,
    );
  return runOfflineCli({ shell, ctx, headers, effectiveTty, localPermit, mcpAddr });
}

function withStateDirOverride(shell: ShellInvocation, ctx: SurfaceContext): SurfaceContext {
  const raw = shell.wireArgs["state_dir"];
  if (typeof raw !== "string") return ctx;
  const stateDir = resolve(ctx.workspaceDir, raw);
  return { ...ctx, stateDir, storePath: `${stateDir}/private/capcli.db` };
}

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  if (argv[0] === "__svc") {
    const { runSvcMain } = await import("./svc.wire.js");
    return runSvcMain(argv, ctx);
  }
  return runShellMain(argv, {
    helpText: buildCliHelpText,
    dispatch: async (shell) => {
      const effectiveCtx = withStateDirOverride(shell, ctx);
      const env = readEnvMap();
      const explicitPermit = shell.permitToken ?? effectiveCtx.permitToken ?? readEnvVar("CAPCLI_PERMIT");
      const rootKeyPermit =
        explicitPermit === undefined && effectiveCtx.isTty && !isAgentHarnessEnv(env)
          ? readOptionalRootKey(effectiveCtx.stateDir)
          : undefined;
      const effectiveTty = resolveEffectiveTty(effectiveCtx.isTty, "human", env);
      return dispatchCliCommand({
        rawShell: shell,
        ctx: effectiveCtx,
        headers: resolveShellHeaders(shell, effectiveTty, env),
        effectiveTty,
        explicitPermit,
        rootKeyPermit,
      });
    },
  });
}
