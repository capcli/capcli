import {
  type ShellDispatch,
  type ShellInvocation,
  createRemoteTransportApp,
  emitControlResult,
  formatSurfaceResult,
  invokeRpcControlVerb,
  normalizeBindAddr,
  prepareShellDispatch,
  resolveRpcEndpoint,
  rpcTlsOptionsFromWire,
  runShellMain,
  serveShellApp,
  writePrimaryFrame,
} from "@capcli/client";
import {
  CapcliDomainError,
  DiagCode,
  type ExitCode,
  FROZEN_LIMITS,
  assertRuntimeEnvConfigCore,
  createCapcliError,
  isAgentHarnessEnv,
  normalizeRpcAddrCore,
  sameSocketEndpoint,
  socketEndpointPath,
  validateUpTls,
  wireStr,
} from "@capcli/protocol";
import {
  acquireExclusiveFileLock,
  fileExists,
  probeUnixSocket,
  readEnvMap,
  readOptionalTextFile,
  resolvePath,
  stringWidth,
} from "@capcli/runtime";
import {
  type SurfaceContext,
  type UpBindPlan,
  type VerbResult,
  assertOfflineDispatchAllowed,
  dispatchVerb,
  resolveWorkspaceMirror,
  runUpCommand,
  withLocalTransportApp,
} from "@capcli/surface";

const onCliWatchTick = (result: VerbResult): void => writePrimaryFrame(formatSurfaceResult(result, true, stringWidth));
const renderSurfaceText = (result: VerbResult, isTty: boolean): string => formatSurfaceResult(result, isTty, stringWidth);

const resolveUpBind = (shell: ShellInvocation, tlsOpts: ReturnType<typeof rpcTlsOptionsFromWire>): UpBindPlan => {
  const rawRpcAddr = wireStr(shell.wireArgs, "rpc_addr");
  const rpcAddr = rawRpcAddr !== undefined ? normalizeRpcAddrCore(rawRpcAddr, { allowHttps: true }) : undefined;
  validateUpTls({
    ...(rpcAddr !== undefined ? { rpc_addr: rpcAddr } : {}),
    ...(tlsOpts?.cert !== undefined ? { rpc_tls_cert: tlsOpts.cert } : {}),
    ...(tlsOpts?.key !== undefined ? { rpc_tls_key: tlsOpts.key } : {}),
    ...(tlsOpts?.ca !== undefined ? { rpc_tls_ca: tlsOpts.ca } : {}),
    ...(tlsOpts?.allow_plaintext_nonloopback !== undefined ? { rpc_allow_plaintext_nonloopback: tlsOpts.allow_plaintext_nonloopback } : {}),
  });
  return {
    webhookAddr: normalizeBindAddr("--webhook-addr", wireStr(shell.wireArgs, "webhook_addr") ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR),
    rpcAddr,
    tls: tlsOpts?.cert !== undefined && tlsOpts.key !== undefined ? { cert: tlsOpts.cert, key: tlsOpts.key, ca: tlsOpts.ca } : undefined,
    allow_plaintext_non_loopback: tlsOpts?.allow_plaintext_nonloopback,
  };
};

async function runLifecycleCli(shell: ShellInvocation, ctx: SurfaceContext, effectiveTty: boolean): Promise<ExitCode> {
  const parsed = shell.command;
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
      : await dispatchVerb(ctx, parsed, { invokeControlVerb: invokeRpcControlVerb });
  return emitControlResult(result, { shell, workspaceDir: ctx.workspaceDir, effectiveTty, suppress: parsed.verb === "up" });
}

const daemonLockHeld = (stateDir: string, endpoint: string): boolean => {
  const lockPath = `${stateDir}/private/capcli.lock`;
  if (!fileExists(lockPath)) return false;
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
  if (explicitEndpoint !== undefined && explicitEndpoint.length > 0) return normalizeRpcAddrCore(explicitEndpoint, { allowHttps: true });
  if (ctx.endpoint !== undefined) return normalizeRpcAddrCore(ctx.endpoint, { allowHttps: true });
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

async function runOfflineCli(ctx: SurfaceContext, dispatch: ShellDispatch, localPermit: string | undefined): Promise<ExitCode> {
  const { shell } = dispatch;
  assertOfflineDispatchAllowed(ctx.storePath, shell.verb);
  const localDispatch = { ...dispatch, permitToken: localPermit };
  if (shell.verb === "mcp")
    return withLocalTransportApp(
      { ...ctx, endpoint: undefined },
      { permitToken: localPermit, headers: {}, isTty: false, readonlyStore: true, renderText: renderSurfaceText },
      (app) => serveShellApp(app, localDispatch),
    );
  return withLocalTransportApp(
    { ...ctx, endpoint: undefined, permitToken: localPermit, onWatchTick: onCliWatchTick },
    { permitToken: localPermit, headers: dispatch.headers, isTty: dispatch.effectiveTty, readonlyStore: shell.verb === "status" },
    (app) => serveShellApp(app, localDispatch),
  );
}

async function dispatchCliCommand(ctx: SurfaceContext, dispatch: ShellDispatch, rootKeyPermit: string | undefined): Promise<ExitCode> {
  const { shell, effectiveTty } = dispatch;
  const explicitPermit = dispatch.permitToken;
  const localPermit = explicitPermit ?? rootKeyPermit;
  if (shell.verb === "init" || shell.verb === "up") return runLifecycleCli(shell, { ...ctx, permitToken: localPermit }, effectiveTty);
  const endpoint = await resolveActiveEndpoint(ctx, wireStr(shell.wireArgs, "env"), wireStr(shell.wireArgs, "rpc_addr"), shell.verb);
  const permitForEndpoint =
    endpoint !== undefined && !sameSocketEndpoint(endpoint, `${ctx.stateDir}/public/capcli.sock`) ? explicitPermit : localPermit;
  if (shell.verb === "down") return runLifecycleCli(shell, { ...ctx, endpoint, permitToken: permitForEndpoint }, effectiveTty);
  if (endpoint !== undefined)
    return serveShellApp(createRemoteTransportApp(endpoint, explicitPermit, ctx.workspaceDir), {
      ...dispatch,
      permitToken: shell.verb === "mcp" ? permitForEndpoint : explicitPermit,
    });
  return runOfflineCli(ctx, dispatch, localPermit);
}

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  if (argv[0] === "__svc") {
    const { runSvcMain } = await import("./svc.wire.js");
    return runSvcMain(argv, ctx);
  }
  return runShellMain(argv, {
    dispatch: async (rawShell) => {
      const rawStateDir = rawShell.wireArgs["state_dir"];
      const effectiveCtx =
        typeof rawStateDir === "string"
          ? {
              ...ctx,
              stateDir: resolvePath(ctx.workspaceDir, rawStateDir),
              storePath: `${resolvePath(ctx.workspaceDir, rawStateDir)}/private/capcli.db`,
            }
          : ctx;
      const env = readEnvMap();
      assertRuntimeEnvConfigCore(env);
      resolveWorkspaceMirror(effectiveCtx.workspaceDir, wireStr(rawShell.wireArgs, "mirror"));
      const dispatch = await prepareShellDispatch(rawShell, effectiveCtx.workspaceDir, effectiveCtx.permitToken, effectiveCtx.isTty, env);
      const rootKeyRaw =
        dispatch.permitToken === undefined && effectiveCtx.isTty && !isAgentHarnessEnv(env)
          ? readOptionalTextFile(`${effectiveCtx.stateDir}/private/keys/root.key`)?.trim()
          : undefined;
      const rootKeyPermit = rootKeyRaw !== undefined && rootKeyRaw.length > 0 ? rootKeyRaw : undefined;
      return dispatchCliCommand(effectiveCtx, dispatch, rootKeyPermit);
    },
  });
}
