import { DiagCode, EXIT_CODES, type ExitCode, createCapcliError, wireStr } from "@capcli/protocol";
import type { ShellInvocation } from "./cli-parse.core.js";
import { emitControlResult } from "./control-emit.wire.js";
import { prepareShellDispatch, runShellMain, serveShellApp } from "./main-shell.wire.js";
import { createRemoteTransportApp } from "./remote-app.wire.js";
import { invokeRpcControlVerb } from "./rpc-client.wire.js";
import { resolveRemoteEndpoint } from "./rpc-endpoint.wire.js";
import type { RemoteClientContext } from "./shell.types.js";

function requireEndpoint(shell: ShellInvocation, ctx: RemoteClientContext): string {
  const explicit = ctx.endpoint !== undefined && ctx.endpoint.length > 0 ? ctx.endpoint : wireStr(shell.wireArgs, "rpc_addr");
  const endpoint = resolveRemoteEndpoint(explicit, ctx.workspaceDir, wireStr(shell.wireArgs, "env"), ctx.env);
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

export async function runRemoteMain(argv: readonly string[], ctx: RemoteClientContext): Promise<ExitCode> {
  return runShellMain(argv, {
    remote: true,
    dispatch: async (rawShell) => {
      const dispatch = await prepareShellDispatch(rawShell, ctx.workspaceDir, ctx.permitToken, ctx.isTty, ctx.env);
      const { shell } = dispatch;
      if (shell.verb === "init" || shell.verb === "up") {
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `capcli-remote cannot run ${shell.verb}; use the full capcli client for local lifecycle verbs`,
          culprit: "caller",
          nextCommand: `capcli ${shell.verb}`,
        });
      }
      const endpoint = requireEndpoint(shell, ctx);
      if (shell.verb === "down") {
        const remote = await invokeRpcControlVerb(endpoint, "down", { mirror: null }, dispatch.permitToken);
        return emitControlResult(
          { ok: true, verb: "down", stateModified: remote.state_modified, data: { stopped: true }, nextCommand: "capcli up" },
          { shell, workspaceDir: ctx.workspaceDir, effectiveTty: dispatch.effectiveTty, suppress: false },
        );
      }
      const app = createRemoteTransportApp(endpoint, dispatch.permitToken, ctx.workspaceDir);
      const exitCode = await serveShellApp(app, dispatch);
      return shell.verb === "mcp" ? EXIT_CODES.OK : exitCode;
    },
  });
}
