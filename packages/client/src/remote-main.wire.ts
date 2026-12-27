import { DiagCode, EXIT_CODES, type ExitCode, type VerbResult, createCapcliError, resolveEffectiveTty } from "@capcli/protocol";
import { readEnvMap } from "@capcli/runtime";
import { buildRemoteCliHelpText } from "./cli-help.core.js";
import { type ShellInvocation, wireStr } from "./cli-parse.core.js";
import { serveTransportCli } from "./cli-serve.wire.js";
import { emitControlResult } from "./control-emit.wire.js";
import { resolveInlineJsonArg } from "./inline-json.wire.js";
import { resolveShellHeaders, runMcpWithApp, runShellMain } from "./main-shell.wire.js";
import { createRemoteTransportApp } from "./remote-app.wire.js";
import { invokeRpcControlVerb } from "./rpc-client.wire.js";
import { resolveRemoteEndpoint } from "./rpc-endpoint.wire.js";
import type { RemoteClientContext } from "./shell.types.js";

function requireEndpoint(shell: ShellInvocation, ctx: RemoteClientContext): string {
  const endpoint =
    ctx.endpoint !== undefined && ctx.endpoint.length > 0
      ? resolveRemoteEndpoint(ctx.endpoint, ctx.workspaceDir, wireStr(shell.wireArgs, "env"), ctx.env)
      : resolveRemoteEndpoint(wireStr(shell.wireArgs, "rpc_addr"), ctx.workspaceDir, wireStr(shell.wireArgs, "env"), ctx.env);
  if (endpoint === undefined || endpoint.length === 0) {
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `capcli-remote ${shell.verb} requires a daemon endpoint; pass --rpc-addr <endpoint>, set CAPCLI_ENDPOINT, set .capcli-root endpoint, or set .capcli-root profiles and pass --env <profile>`,
      culprit: "caller",
      nextCommand: `capcli-remote ${shell.verb} --rpc-addr <endpoint>`,
    });
  }
  return endpoint;
}

async function runRemoteDown(
  shell: ShellInvocation,
  ctx: RemoteClientContext,
  endpoint: string,
  permitToken: string | undefined,
  effectiveTty: boolean,
): Promise<ExitCode> {
  const remote = await invokeRpcControlVerb(endpoint, "down", { mirror: null }, permitToken);
  const result: VerbResult = {
    ok: true,
    verb: "down",
    stateModified: remote.state_modified,
    data: { stopped: true },
    nextCommand: "capcli up",
  };
  return emitControlResult(result, { shell, workspaceDir: ctx.workspaceDir, effectiveTty, suppress: false });
}

const assertRemoteVerb = (verb: string): void => {
  if (verb === "init" || verb === "up") {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `capcli-remote cannot run ${verb}; use the full capcli client for local lifecycle verbs`,
      culprit: "caller",
      nextCommand: `capcli ${verb}`,
    });
  }
};

export async function runRemoteMain(argv: readonly string[], ctx: RemoteClientContext): Promise<ExitCode> {
  return runShellMain(argv, {
    helpText: buildRemoteCliHelpText,
    dispatch: async (rawShell) => {
      const shell = resolveInlineJsonArg(rawShell, ctx.workspaceDir);
      assertRemoteVerb(shell.verb);
      const env = ctx.env ?? readEnvMap();
      const permitToken = shell.permitToken ?? ctx.permitToken ?? env["CAPCLI_PERMIT"];
      const effectiveTty = resolveEffectiveTty(ctx.isTty, "human", env);
      const endpoint = requireEndpoint(shell, ctx);
      if (shell.verb === "down") return runRemoteDown(shell, ctx, endpoint, permitToken, effectiveTty);
      if (shell.verb === "mcp") {
        await runMcpWithApp(
          createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir),
          wireStr(shell.wireArgs, "mcp_addr"),
          permitToken,
        );
        return EXIT_CODES.OK;
      }
      return serveTransportCli(createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir), {
        argv: shell.passthroughArgv,
        isTty: effectiveTty,
        authHeader: permitToken,
        headers: resolveShellHeaders(shell, effectiveTty, env),
        ...(typeof shell.wireArgs["secret_value"] === "string" ? { extraArgs: { secret_value: shell.wireArgs["secret_value"] } } : {}),
      });
    },
  });
}
