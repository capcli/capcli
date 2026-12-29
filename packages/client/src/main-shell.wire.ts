import { type CapcliVerb, type ExitCode, TRANSPORT_HEADERS, resolveSessionId } from "@capcli/protocol";
import { wireStr } from "@capcli/protocol";
import { registerShutdownHook } from "@capcli/runtime";
import type { TransportApp } from "@dyffr/contracts";
import { type ShellInvocation, parseMetaAction, parseShellInvocation, rejectBannedFlags, scanOutputFormat } from "./cli-parse.core.js";
import { emitHelp, emitVersion, handleShellFailure } from "./control-emit.wire.js";
import { parseMcpHttpAddr } from "./flag-values.core.js";
import { serveMcpHttp } from "./mcp-http.wire.js";
import { serveMcpStdio } from "./mcp-stdio.wire.js";

export function resolveShellHeaders(
  shell: ShellInvocation,
  effectiveTty: boolean,
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const rawSession = shell.headers[TRANSPORT_HEADERS.SESSION] ?? wireStr(shell.wireArgs, "session");
  const sessionId = resolveSessionId(rawSession, env);
  return {
    ...shell.headers,
    [TRANSPORT_HEADERS.TTY]: effectiveTty ? "1" : "0",
    ...(sessionId !== undefined && shell.headers[TRANSPORT_HEADERS.SESSION] === undefined
      ? { [TRANSPORT_HEADERS.SESSION]: sessionId }
      : {}),
  };
}

async function serveMcpHttpUntilStopped(app: TransportApp, mcpAddr: string, permitToken: string | undefined): Promise<void> {
  const handle = await serveMcpHttp(app, { ...parseMcpHttpAddr(mcpAddr), permitToken });
  const { promise: stopped, resolve: resolveStopped } = Promise.withResolvers<void>();
  const detach = registerShutdownHook(async () => {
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

export async function runMcpWithApp(app: TransportApp, mcpAddr: string | undefined, permitToken: string | undefined): Promise<void> {
  if (mcpAddr !== undefined) parseMcpHttpAddr(mcpAddr);
  if (mcpAddr !== undefined) await serveMcpHttpUntilStopped(app, mcpAddr, permitToken);
  else await serveMcpStdio(app, { transport: "stdio" });
}

export interface ShellMainSpec {
  readonly helpText: (verb: CapcliVerb | undefined) => string;
  readonly dispatch: (shell: ShellInvocation, argv: readonly string[]) => Promise<ExitCode>;
}

export async function runShellMain(argv: readonly string[], spec: ShellMainSpec): Promise<ExitCode> {
  try {
    rejectBannedFlags(argv);
    const meta = parseMetaAction(argv);
    if (meta.kind === "help") return emitHelp(spec.helpText, meta.verb, meta.format);
    if (meta.kind === "version") return emitVersion(meta.format);
    const lenient = parseShellInvocation(meta.argv, { allowMissingRequired: true });
    if (lenient.wireArgs["help"] === true) return emitHelp(spec.helpText, lenient.verb, lenient.format);
    return await spec.dispatch(parseShellInvocation(meta.argv), meta.argv);
  } catch (error) {
    return handleShellFailure(error instanceof Error ? error : null, scanOutputFormat(argv));
  }
}
