import {
  type ClientInvocation,
  type RpcTlsFlagOptions,
  type ShellDispatch,
  createRemoteTransportApp,
  emitControlResult,
  formatSurfaceResult,
  invokeRpcControlVerb,
  isAgentHarnessEnv,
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
  createCapcliError,
  normalizeRpcAddrCore,
  optField,
  sameSocketEndpoint,
  socketEndpointPath,
  validateUpTls,
  wireStr,
} from "@capcli/protocol";
import {
  acquireExclusiveFileLock,
  assertRuntimeEnvConfigCore,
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

const resolveUpBind = (invocation: ClientInvocation, tlsOpts: RpcTlsFlagOptions | undefined): UpBindPlan => {
  const rawRpcAddr = wireStr(invocation.wire_args, "rpc_addr");
  const rpcAddr = rawRpcAddr !== undefined ? normalizeRpcAddrCore(rawRpcAddr, { allow_https: true }) : undefined;
  validateUpTls({
    ...optField("rpc_addr", rpcAddr),
    ...optField("rpc_tls_cert", tlsOpts?.cert),
    ...optField("rpc_tls_key", tlsOpts?.key),
    ...optField("rpc_tls_ca", tlsOpts?.ca),
    ...optField("rpc_allow_plaintext_nonloopback", tlsOpts?.allow_plaintext_nonloopback),
  });
  return {
    webhookAddr: normalizeBindAddr("--webhook-addr", wireStr(invocation.wire_args, "webhook_addr") ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR),
    rpcAddr,
    tls: tlsOpts?.cert !== undefined && tlsOpts.key !== undefined ? { cert: tlsOpts.cert, key: tlsOpts.key, ca: tlsOpts.ca } : undefined,
    allow_plaintext_non_loopback: tlsOpts?.allow_plaintext_nonloopback,
  };
};

async function runLifecycleCli(invocation: ClientInvocation, ctx: SurfaceContext, effectiveTty: boolean): Promise<ExitCode> {
  const parsed = invocation.command;
  const result =
    parsed.verb === "up"
      ? await runUpCommand(
          { ...ctx, isTty: effectiveTty },
          parsed.options,
          invocation.format,
          resolveUpBind(invocation, rpcTlsOptionsFromWire(invocation.wire_args)),
          {
            render: renderSurfaceText,
            writeLine: writePrimaryFrame,
          },
        )
      : await dispatchVerb(ctx, parsed, { invokeControlVerb: invokeRpcControlVerb });
  return emitControlResult(result, {
    invocation,
    workspace_dir: ctx.workspaceDir,
    effective_tty: effectiveTty,
    suppress: parsed.verb === "up",
  });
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
  if (explicitEndpoint !== undefined && explicitEndpoint.length > 0) return normalizeRpcAddrCore(explicitEndpoint, { allow_https: true });
  if (ctx.endpoint !== undefined) return normalizeRpcAddrCore(ctx.endpoint, { allow_https: true });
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
    next_command: "capcli down",
  });
}

async function runOfflineCli(ctx: SurfaceContext, dispatch: ShellDispatch, localPermit: string | undefined): Promise<ExitCode> {
  const { invocation } = dispatch;
  assertOfflineDispatchAllowed(ctx.storePath, invocation.verb);
  const localDispatch = { ...dispatch, permit_token: localPermit };
  const mcp = invocation.verb === "mcp";
  return withLocalTransportApp(
    { ...ctx, endpoint: undefined, ...(mcp ? {} : { permitToken: localPermit, onWatchTick: onCliWatchTick }) },
    {
      permitToken: localPermit,
      headers: mcp ? {} : dispatch.headers,
      isTty: mcp ? false : dispatch.effective_tty,
      readonlyStore: mcp || invocation.verb === "status",
      ...(mcp ? { renderText: renderSurfaceText } : {}),
    },
    (app) => serveShellApp(app, localDispatch),
  );
}

async function dispatchCliCommand(ctx: SurfaceContext, dispatch: ShellDispatch, rootKeyPermit: string | undefined): Promise<ExitCode> {
  const { invocation, effective_tty: effectiveTty } = dispatch;
  const explicitPermit = dispatch.permit_token;
  const localPermit = explicitPermit ?? rootKeyPermit;
  if (invocation.verb === "init" || invocation.verb === "up")
    return runLifecycleCli(invocation, { ...ctx, permitToken: localPermit }, effectiveTty);
  const endpoint = await resolveActiveEndpoint(
    ctx,
    wireStr(invocation.wire_args, "env"),
    wireStr(invocation.wire_args, "rpc_addr"),
    invocation.verb,
  );
  const permitForEndpoint =
    endpoint !== undefined && !sameSocketEndpoint(endpoint, `${ctx.stateDir}/public/capcli.sock`) ? explicitPermit : localPermit;
  if (invocation.verb === "down") return runLifecycleCli(invocation, { ...ctx, endpoint, permitToken: permitForEndpoint }, effectiveTty);
  if (endpoint !== undefined)
    return serveShellApp(createRemoteTransportApp(endpoint, explicitPermit, ctx.workspaceDir), {
      ...dispatch,
      permit_token: invocation.verb === "mcp" ? permitForEndpoint : explicitPermit,
    });
  return runOfflineCli(ctx, dispatch, localPermit);
}

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  if (argv[0] === "__svc") {
    const { runSvcMain } = await import("./svc.wire.js");
    return runSvcMain(argv, ctx);
  }
  return runShellMain(argv, {
    dispatch: async (rawInvocation) => {
      const rawStateDir = rawInvocation.wire_args["state_dir"];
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
      resolveWorkspaceMirror(effectiveCtx.workspaceDir, wireStr(rawInvocation.wire_args, "mirror"));
      const dispatch = await prepareShellDispatch(
        rawInvocation,
        effectiveCtx.workspaceDir,
        effectiveCtx.permitToken,
        effectiveCtx.isTty,
        env,
      );
      const rootKeyRaw =
        dispatch.permit_token === undefined && effectiveCtx.isTty && !isAgentHarnessEnv(env)
          ? readOptionalTextFile(`${effectiveCtx.stateDir}/private/keys/root.key`)?.trim()
          : undefined;
      const rootKeyPermit = rootKeyRaw !== undefined && rootKeyRaw.length > 0 ? rootKeyRaw : undefined;
      return dispatchCliCommand(effectiveCtx, dispatch, rootKeyPermit);
    },
  });
}
