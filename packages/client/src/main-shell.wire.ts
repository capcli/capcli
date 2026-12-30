import { type ExitCode, TRANSPORT_HEADERS, resolveEffectiveTty, resolveSessionId, wireStr } from "@capcli/protocol";
import { awaitShutdownStop, readEnvMap } from "@capcli/runtime";
import { parseMcpHttpAddr } from "./addr.core.js";
import {
  type ShellInvocation,
  parseMetaAction,
  parseShellInvocation,
  rejectBannedFlags,
  scanOutputFormat,
  validateShellInvocation,
} from "./cli-parse.core.js";
import { serveTransportCli } from "./cli-serve.wire.js";
import type { TransportApp } from "./client.types.js";
import { emitHelp, emitVersion, handleShellFailure } from "./control-emit.wire.js";
import { serveMcpHttp } from "./mcp-http.wire.js";
import { serveMcpStdio } from "./mcp-stdio.wire.js";
import { resolveInlineJsonArg } from "./rpc-arg-resolve.wire.js";

export function resolveShellHeaders(
  shell: ShellInvocation,
  effectiveTty: boolean,
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const sessionId = resolveSessionId(shell.headers[TRANSPORT_HEADERS.SESSION] ?? wireStr(shell.wireArgs, "session"), env);
  return {
    ...shell.headers,
    [TRANSPORT_HEADERS.TTY]: effectiveTty ? "1" : "0",
    ...(sessionId !== undefined && shell.headers[TRANSPORT_HEADERS.SESSION] === undefined
      ? { [TRANSPORT_HEADERS.SESSION]: sessionId }
      : {}),
  };
}

export interface ShellDispatch {
  readonly shell: ShellInvocation;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly permitToken: string | undefined;
  readonly effectiveTty: boolean;
  readonly headers: Readonly<Record<string, string>>;
}

export async function prepareShellDispatch(
  rawShell: ShellInvocation,
  workspaceDir: string,
  ctxPermitToken: string | undefined,
  isTty: boolean,
  env: Readonly<Record<string, string | undefined>> = readEnvMap(),
): Promise<ShellDispatch> {
  const shell = await resolveInlineJsonArg(rawShell, workspaceDir);
  const effectiveTty = resolveEffectiveTty(isTty, "human", env);
  return {
    shell,
    env,
    permitToken: shell.permitToken ?? ctxPermitToken ?? env["CAPCLI_PERMIT"],
    effectiveTty,
    headers: resolveShellHeaders(shell, effectiveTty, env),
  };
}

export async function runMcpWithApp(app: TransportApp, mcpAddr: string | undefined, permitToken: string | undefined): Promise<void> {
  if (mcpAddr === undefined) {
    await serveMcpStdio(app, { transport: "stdio", ...(permitToken !== undefined ? { authHeader: permitToken } : {}) });
    return;
  }
  const handle = await serveMcpHttp(app, { ...parseMcpHttpAddr(mcpAddr), permitToken });
  await awaitShutdownStop(handle);
}

export async function serveShellApp(app: TransportApp, dispatch: ShellDispatch): Promise<ExitCode> {
  if (dispatch.shell.verb === "mcp") {
    await runMcpWithApp(app, wireStr(dispatch.shell.wireArgs, "mcp_addr"), dispatch.permitToken);
    return 0;
  }
  return serveTransportCli(app, dispatch.shell, {
    isTty: dispatch.effectiveTty,
    authHeader: dispatch.permitToken,
    headers: dispatch.headers,
  });
}

export interface ShellMainSpec {
  readonly remote?: boolean | undefined;
  readonly dispatch: (shell: ShellInvocation, argv: readonly string[]) => Promise<ExitCode>;
}

export async function runShellMain(argv: readonly string[], spec: ShellMainSpec): Promise<ExitCode> {
  try {
    rejectBannedFlags(argv);
    const meta = parseMetaAction(argv);
    if (meta.kind === "help") return emitHelp(meta.verb, meta.format, {}, spec.remote === true);
    if (meta.kind === "version") return emitVersion(meta.format);
    const shell = parseShellInvocation(meta.argv, { allowMissingRequired: true });
    if (shell.wireArgs["help"] === true) return emitHelp(shell.verb, shell.format, shell.wireArgs, spec.remote === true);
    validateShellInvocation(shell);
    return await spec.dispatch(shell, meta.argv);
  } catch (error) {
    return handleShellFailure(error instanceof Error ? error : null, scanOutputFormat(argv));
  }
}
