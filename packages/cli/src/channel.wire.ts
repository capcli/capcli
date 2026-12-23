import {
  type ExtractedShellArgs,
  buildCliHelpText,
  createRemoteTransportApp,
  emitControlResult,
  formatSurfaceResult,
  isAgentHarnessEnv,
  normalizeRpcAddr,
  probeUnixSocket,
  registerCliEntrypoint,
  resolveEffectiveTty,
  resolveInlineJsonArg,
  resolvePath,
  resolveRpcEndpoint,
  resolveShellHeaders,
  resolveWorkspaceDir,
  rpcTlsOptionsFromWire,
  runShellMain,
  serveDyffrCli,
  stringWidth,
  wireString,
  writeStdoutFrame,
} from "@capcli/client";
import { assertRuntimeEnvConfig, detectStoreIsolation } from "@capcli/engine";
import { DiagCode, type ExitCode, createCapcliError, resolveStateDir } from "@capcli/protocol";
import { newTraceId, readEnvMap, readEnvVar, readHostUid, readOptionalTextFile } from "@capcli/runtime";
import { resolveWorkspaceMirror } from "@capcli/surface";
import { type SurfaceContext, type VerbResult, buildParsedCommandFromTransport } from "@capcli/surface";
import { readProcessArgv } from "./argv.adapter.js";
import { dispatchVerb, runUpCommand } from "./lifecycle.wire.js";
import { runMcpVerb, withLocalTransportApp } from "./mcp-channel.wire.js";

const onCliWatchTick = (result: VerbResult): void => writeStdoutFrame(formatSurfaceResult(result, true, stringWidth));
const readOptionalRootKey = (stateDir: string): string | undefined => {
  const raw = readOptionalTextFile(`${stateDir}/private/keys/root.key`)?.trim();
  return raw !== undefined && raw.length > 0 ? raw : undefined;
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
  const result =
    parsed.verb === "up"
      ? await runUpCommand({ ...ctx, isTty: effectiveTty }, parsed.options, shell.format, rpcTlsOptionsFromWire(shell.wireArgs))
      : await dispatchVerb(ctx, parsed);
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
  if (detectStoreIsolation(ctx.storePath) === "host-confined" && shell.verb !== "verify") {
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: "daemon offline in host-confined mode; connect via CAPCLI_ENDPOINT or start capcli up",
      culprit: "caller",
      nextCommand: "capcli up",
    });
  }
  if (shell.verb === "mcp") return runMcpVerb(ctx, undefined, localPermit, mcpAddr);
  return withLocalTransportApp(
    { ...ctx, endpoint: undefined, permitToken: localPermit, onWatchTick: onCliWatchTick },
    localPermit,
    headers,
    effectiveTty,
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
  assertRuntimeEnvConfig();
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

registerCliEntrypoint(readProcessArgv(), (argv, env, isTty) => {
  const workspaceDir = resolveWorkspaceDir();
  const stateDir = resolveStateDir(env["CAPCLI_STATE_DIR"], workspaceDir);
  return runCliMain(argv, { workspaceDir, stateDir, storePath: `${stateDir}/private/capcli.db`, isTty, hostUid: readHostUid() });
});
