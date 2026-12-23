import {
  type ExtractedShellArgs,
  buildCliHelpText,
  createRemoteTransportApp,
  emitControlResult,
  formatSurfaceResult,
  invokeRpcControlVerb,
  isAgentHarnessEnv,
  normalizeBindAddr,
  normalizeRpcAddr,
  parseMcpHttpAddr,
  probeUnixSocket,
  resolveEffectiveTty,
  resolveInlineJsonArg,
  resolvePath,
  resolveRpcEndpoint,
  resolveShellHeaders,
  rpcTlsOptionsFromWire,
  runMcpWithApp,
  runShellMain,
  serveDyffrCli,
  stringWidth,
  wireString,
  writePrimaryFrame,
} from "@capcli/client";
import { EXIT_CODES, type ExitCode, FROZEN_LIMITS, validateUpTls } from "@capcli/protocol";
import { newTraceId, readEnvMap, readEnvVar, readOptionalTextFile } from "@capcli/runtime";
import {
  type UpBindPlan,
  assertCliEnvReady,
  assertOfflineDispatchAllowed,
  dispatchVerb,
  resolveWorkspaceMirror,
  runUpCommand,
  withLocalTransportApp,
} from "@capcli/surface";
import { type SurfaceContext, type VerbCommandOptions, type VerbResult, buildParsedCommandFromTransport } from "@capcli/surface";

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

const resolveUpBind = (opts: VerbCommandOptions, tlsOpts: ReturnType<typeof rpcTlsOptionsFromWire>): UpBindPlan => {
  const rpcAddr =
    opts.rpcAddr !== undefined
      ? normalizeRpcAddr(opts.rpcAddr, opts.rpcAddr.startsWith("https://") && tlsOpts?.cert !== undefined ? "init" : "up")
      : undefined;
  validateUpTls({
    ...(rpcAddr !== undefined ? { rpc_addr: rpcAddr } : {}),
    ...(tlsOpts?.cert !== undefined ? { rpc_tls_cert: tlsOpts.cert } : {}),
    ...(tlsOpts?.key !== undefined ? { rpc_tls_key: tlsOpts.key } : {}),
    ...(tlsOpts?.ca !== undefined ? { rpc_tls_ca: tlsOpts.ca } : {}),
    ...(tlsOpts?.allowPlaintextNonLoopback !== undefined ? { rpc_allow_plaintext_nonloopback: tlsOpts.allowPlaintextNonLoopback } : {}),
  });
  return {
    webhookAddr: normalizeBindAddr("--webhook-addr", opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR),
    rpcAddr,
    tls: tlsOpts?.cert !== undefined && tlsOpts.key !== undefined ? { cert: tlsOpts.cert, key: tlsOpts.key, ca: tlsOpts.ca } : undefined,
    allowPlaintextNonLoopback: tlsOpts?.allowPlaintextNonLoopback,
  };
};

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
  const rpc = { invokeControlVerb: invokeRpcControlVerb };
  const result =
    parsed.verb === "up"
      ? await runUpCommand(
          { ...ctx, isTty: effectiveTty },
          parsed.options,
          shell.format,
          resolveUpBind(parsed.options, rpcTlsOptionsFromWire(shell.wireArgs)),
          {
            render: renderSurfaceText,
            writeLine: writePrimaryFrame,
          },
        )
      : await dispatchVerb(ctx, parsed, rpc);
  return emitControlResult(result, {
    shell,
    workspaceDir: ctx.workspaceDir,
    effectiveTty,
    pick: parsed.options.pick,
    out: parsed.options.out,
    quiet: parsed.options.quiet === true,
    noColor: parsed.options.noColor === true,
    suppress: parsed.verb === "up",
  });
}

async function resolveActiveEndpoint(ctx: SurfaceContext, envName?: string, explicitEndpoint?: string): Promise<string | undefined> {
  if (explicitEndpoint !== undefined && explicitEndpoint.length > 0) return normalizeRpcAddr(explicitEndpoint, "init");
  if (ctx.endpoint !== undefined) return normalizeRpcAddr(ctx.endpoint, "init");
  const configured = resolveRpcEndpoint(ctx.stateDir, undefined, ctx.workspaceDir, envName);
  if (configured.startsWith("http://") || configured.startsWith("https://")) return configured;
  return (await probeUnixSocket(configured)) ? configured : undefined;
}

async function runOfflineCli(input: {
  readonly shell: ExtractedShellArgs;
  readonly ctx: SurfaceContext;
  readonly headers: Readonly<Record<string, string>>;
  readonly effectiveTty: boolean;
  readonly localPermit: string | undefined;
  readonly mcpAddr: string | undefined;
}): Promise<ExitCode> {
  const { shell, ctx, headers, effectiveTty, localPermit, mcpAddr } = input;
  assertOfflineDispatchAllowed(ctx.storePath, shell.verb);
  if (shell.verb === "mcp") return runMcpVerb(ctx, undefined, localPermit, mcpAddr);
  return withLocalTransportApp(
    { ...ctx, endpoint: undefined, permitToken: localPermit, onWatchTick: onCliWatchTick },
    { permitToken: localPermit, headers, isTty: effectiveTty },
    (app) => serveDyffrCli(app, { argv: shell.passthroughArgv, isTty: effectiveTty, authHeader: localPermit, headers }),
  );
}

async function dispatchCliCommand(input: {
  readonly rawShell: ExtractedShellArgs;
  readonly ctx: SurfaceContext;
  readonly headers: Readonly<Record<string, string>>;
  readonly effectiveTty: boolean;
  readonly explicitPermit: string | undefined;
  readonly rootKeyPermit: string | undefined;
}): Promise<ExitCode> {
  const { rawShell, ctx, headers, effectiveTty, explicitPermit, rootKeyPermit } = input;
  assertCliEnvReady();
  resolveWorkspaceMirror(ctx.workspaceDir, wireString(rawShell, "mirror"));
  const shell = resolveInlineJsonArg(rawShell, ctx.workspaceDir);
  const localPermit = explicitPermit ?? rootKeyPermit;
  if (shell.verb === "init" || shell.verb === "up")
    return runLifecycleCli(shell, { ...ctx, permitToken: localPermit }, effectiveTty, headers);
  const envName = wireString(shell, "env");
  const endpoint = await resolveActiveEndpoint(ctx, envName, wireString(shell, "rpc_addr"));
  const mcpAddr = wireString(shell, "mcp_addr");
  const permitForEndpoint = endpoint !== undefined && endpoint !== `${ctx.stateDir}/public/capcli.sock` ? explicitPermit : localPermit;
  if (shell.verb === "down") return runLifecycleCli(shell, { ...ctx, endpoint, permitToken: permitForEndpoint }, effectiveTty, headers);
  if (shell.verb === "mcp" && endpoint !== undefined) return runMcpVerb(ctx, endpoint, permitForEndpoint, mcpAddr);
  if (endpoint !== undefined) {
    return serveDyffrCli(createRemoteTransportApp(endpoint, explicitPermit, ctx.workspaceDir), {
      argv: shell.passthroughArgv,
      isTty: effectiveTty,
      authHeader: explicitPermit,
      headers,
    });
  }
  return runOfflineCli({ shell, ctx, headers, effectiveTty, localPermit, mcpAddr });
}

function withStateDirOverride(shell: ExtractedShellArgs, ctx: SurfaceContext): SurfaceContext {
  const raw = shell.wireArgs["state_dir"];
  if (typeof raw !== "string") return ctx;
  const stateDir = resolvePath(ctx.workspaceDir, raw);
  return { ...ctx, stateDir, storePath: `${stateDir}/private/capcli.db` };
}

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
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
