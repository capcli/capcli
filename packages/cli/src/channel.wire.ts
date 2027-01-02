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
  wireSyncOfAxisCore,
  writePrimaryFrame,
} from "@capcli/client";
import {
  CLI_FLAG_SPECS,
  CapcliDomainError,
  DiagCode,
  type ExitCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type VerbResult,
  createCapcliError,
  isOutputFormat,
  normalizeRpcAddrCore,
  optField,
  parsedCommandOfWireCore,
  positionalKeysForCore,
  sameSocketEndpoint,
  socketEndpointPath,
  validateUpTls,
  wireStr,
} from "@capcli/protocol";
import {
  acquireExclusiveFileLock,
  assertRuntimeEnvConfig,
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
  assertOfflineDispatchAllowed,
  dispatchVerb,
  resolveWorkspaceMirror,
  runUpCommand,
  withLocalTransportApp,
} from "@capcli/surface";

const onCliWatchTick = (result: VerbResult): void => writePrimaryFrame(formatSurfaceResult(result, true, stringWidth));
const renderSurfaceText = (result: VerbResult, isTty: boolean): string => formatSurfaceResult(result, isTty, stringWidth);

const wireArgsOf = (invocation: ClientInvocation): JcsObject => {
  const wire: Record<string, JcsValue> = {
    ...invocation.transport.args,
    ...invocation.cli_args,
    ...wireSyncOfAxisCore(invocation.transport.sync),
  };
  for (const spec of CLI_FLAG_SPECS) {
    if (spec.header_key === undefined || wire[spec.wire_key] !== undefined) continue;
    const raw = invocation.transport.headers?.[spec.header_key];
    if (raw !== undefined) wire[spec.wire_key] = spec.kind === "boolean" ? raw === "true" : raw;
  }
  return wire;
};

const resolveUpBind = (invocation: ClientInvocation, tlsOpts: RpcTlsFlagOptions | undefined): UpBindPlan => {
  const wire = wireArgsOf(invocation);
  const rawRpcAddr = wireStr(wire, "rpc_addr");
  const rpcAddr = rawRpcAddr !== undefined ? normalizeRpcAddrCore(rawRpcAddr, { allow_https: true }) : undefined;
  validateUpTls({
    ...optField("rpc_addr", rpcAddr),
    ...optField("rpc_tls_cert", tlsOpts?.cert),
    ...optField("rpc_tls_key", tlsOpts?.key),
    ...optField("rpc_tls_ca", tlsOpts?.ca),
    ...optField("rpc_allow_plaintext_nonloopback", tlsOpts?.allow_plaintext_nonloopback),
  });
  return {
    webhook_addr: normalizeBindAddr("--webhook-addr", wireStr(wire, "webhook_addr") ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR),
    rpc_addr: rpcAddr,
    tls: tlsOpts?.cert !== undefined && tlsOpts.key !== undefined ? { cert: tlsOpts.cert, key: tlsOpts.key, ca: tlsOpts.ca } : undefined,
    allow_plaintext_non_loopback: tlsOpts?.allow_plaintext_nonloopback,
  };
};

async function runLifecycleCli(invocation: ClientInvocation, ctx: SurfaceContext, effectiveTty: boolean): Promise<ExitCode> {
  const wire = wireArgsOf(invocation);
  const positional = positionalKeysForCore(invocation.verb).flatMap((key) => {
    const value = wire[key];
    return typeof value === "string" ? [value] : [];
  });
  const parsed = parsedCommandOfWireCore(invocation.verb, positional, wire);
  const rawFormat = invocation.transport.sync.format;
  const format = rawFormat !== undefined && isOutputFormat(rawFormat) ? rawFormat : undefined;
  const result =
    parsed.verb === "up"
      ? await runUpCommand(
          { ...ctx, is_tty: effectiveTty },
          parsed.options,
          format,
          resolveUpBind(invocation, rpcTlsOptionsFromWire(wire)),
          {
            render: renderSurfaceText,
            write_line: writePrimaryFrame,
          },
        )
      : await dispatchVerb(ctx, parsed, { invoke_control_verb: invokeRpcControlVerb });
  return emitControlResult(result, {
    invocation,
    workspace_dir: ctx.workspace_dir,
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
  const configured = resolveRpcEndpoint(ctx.state_dir, undefined, ctx.workspace_dir, envName);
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
  if (!daemonLockHeld(ctx.state_dir, configured)) return undefined;
  throw createCapcliError({
    code: DiagCode.E_IO_UPSTREAM,
    remedy: `daemon lock ${ctx.state_dir}/private/capcli.lock is held but daemon endpoint ${configured} did not answer${probeFailure !== undefined ? ` (${probeFailure})` : ""}; refusing offline dispatch against a live daemon; retry, or run capcli down and then capcli up`,
    culprit: "engine",
    retryable: true,
    next_command: "capcli down",
  });
}

async function runOfflineCli(ctx: SurfaceContext, dispatch: ShellDispatch, localPermit: string | undefined): Promise<ExitCode> {
  const { invocation } = dispatch;
  assertOfflineDispatchAllowed(ctx.store_path, invocation.verb);
  const localDispatch = { ...dispatch, permit_token: localPermit };
  const mcp = invocation.verb === "mcp";
  return withLocalTransportApp(
    { ...ctx, endpoint: undefined, ...(mcp ? {} : { permit_token: localPermit, on_watch_tick: onCliWatchTick }) },
    {
      permit_token: localPermit,
      headers: mcp ? {} : dispatch.headers,
      is_tty: mcp ? false : dispatch.effective_tty,
      readonly_store: mcp || invocation.verb === "status",
      ...(mcp ? { render_text: renderSurfaceText } : {}),
    },
    (app) => serveShellApp(app, localDispatch),
  );
}

async function dispatchCliCommand(ctx: SurfaceContext, dispatch: ShellDispatch, rootKeyPermit: string | undefined): Promise<ExitCode> {
  const { invocation, effective_tty: effectiveTty } = dispatch;
  const explicitPermit = dispatch.permit_token;
  const localPermit = explicitPermit ?? rootKeyPermit;
  if (invocation.verb === "init" || invocation.verb === "up")
    return runLifecycleCli(invocation, { ...ctx, permit_token: localPermit }, effectiveTty);
  const endpoint = await resolveActiveEndpoint(
    ctx,
    wireStr(wireArgsOf(invocation), "env"),
    wireStr(wireArgsOf(invocation), "rpc_addr"),
    invocation.verb,
  );
  const permitForEndpoint =
    endpoint !== undefined && !sameSocketEndpoint(endpoint, `${ctx.state_dir}/public/capcli.sock`) ? explicitPermit : localPermit;
  if (invocation.verb === "down") return runLifecycleCli(invocation, { ...ctx, endpoint, permit_token: permitForEndpoint }, effectiveTty);
  if (endpoint !== undefined)
    return serveShellApp(createRemoteTransportApp(endpoint, explicitPermit, ctx.workspace_dir), {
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
      const rawStateDir = wireArgsOf(rawInvocation)["state_dir"];
      const effectiveCtx =
        typeof rawStateDir === "string"
          ? {
              ...ctx,
              state_dir: resolvePath(ctx.workspace_dir, rawStateDir),
              store_path: `${resolvePath(ctx.workspace_dir, rawStateDir)}/private/capcli.db`,
            }
          : ctx;
      const env = readEnvMap();
      assertRuntimeEnvConfig(env);
      resolveWorkspaceMirror(effectiveCtx.workspace_dir, wireStr(wireArgsOf(rawInvocation), "mirror"));
      const dispatch = await prepareShellDispatch(
        rawInvocation,
        effectiveCtx.workspace_dir,
        effectiveCtx.permit_token,
        effectiveCtx.is_tty,
        env,
      );
      const rootKeyRaw =
        dispatch.permit_token === undefined && effectiveCtx.is_tty && !isAgentHarnessEnv(env)
          ? readOptionalTextFile(`${effectiveCtx.state_dir}/private/keys/root.key`)?.trim()
          : undefined;
      const rootKeyPermit = rootKeyRaw !== undefined && rootKeyRaw.length > 0 ? rootKeyRaw : undefined;
      return dispatchCliCommand(effectiveCtx, dispatch, rootKeyPermit);
    },
  });
}
