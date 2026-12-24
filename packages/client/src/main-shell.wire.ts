import { type CapcliVerb, type ExitCode, parseMetaAction, rejectBannedFlags, scanOutputFormat } from "@capcli/protocol";
import { TRANSPORT_HEADERS } from "@capcli/protocol";
import { registerShutdownHook } from "@capcli/runtime";
import type { TransportApp } from "@dyffr/contracts";
import { emitHelp, emitVersion, handleShellFailure } from "./control-emit.wire.js";
import { extractCapcliShellArgs, parseMcpHttpAddr } from "./flag-values.core.js";
import { serveMcpHttpAdapter } from "./mcp-http.wire.js";
import { serveMcpAdapter } from "./mcp-stdio.wire.js";
import { resolveSessionId } from "./session-policy.core.js";
import type { ExtractedShellArgs } from "./shell.types.js";

export const wireString = (shell: ExtractedShellArgs, key: string): string | undefined =>
  typeof shell.wireArgs[key] === "string" && shell.wireArgs[key].length > 0 ? shell.wireArgs[key] : undefined;

export function resolveShellHeaders(
  shell: ExtractedShellArgs,
  effectiveTty: boolean,
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const rawSession = shell.headers[TRANSPORT_HEADERS.SESSION] ?? wireString(shell, "session");
  const sessionId = resolveSessionId(rawSession, env);
  return {
    ...shell.headers,
    [TRANSPORT_HEADERS.TTY]: effectiveTty ? "1" : "0",
    ...(sessionId !== undefined && shell.headers[TRANSPORT_HEADERS.SESSION] === undefined
      ? { [TRANSPORT_HEADERS.SESSION]: sessionId }
      : {}),
  };
}

export const runMcpServer: typeof serveMcpAdapter = serveMcpAdapter;

async function serveMcpHttpUntilStopped(app: TransportApp, mcpAddr: string, permitToken: string | undefined): Promise<void> {
  const handle = await serveMcpHttpAdapter(app, { ...parseMcpHttpAddr(mcpAddr), permitToken });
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
  else await runMcpServer(app, { transport: "stdio" });
}

export interface ShellMainSpec {
  readonly helpText: (verb: CapcliVerb | undefined) => string;
  readonly dispatch: (shell: ExtractedShellArgs, argv: readonly string[]) => Promise<ExitCode>;
}

export async function runShellMain(argv: readonly string[], spec: ShellMainSpec): Promise<ExitCode> {
  try {
    rejectBannedFlags(argv);
    const meta = parseMetaAction(argv);
    if (meta.kind === "help") return emitHelp(spec.helpText, meta.verb, meta.format);
    if (meta.kind === "version") return emitVersion(meta.format);
    const lenient = extractCapcliShellArgs(meta.argv, { allowMissingRequired: true });
    if (lenient.wireArgs["help"] === true) return emitHelp(spec.helpText, lenient.verb, lenient.format);
    return await spec.dispatch(extractCapcliShellArgs(meta.argv), meta.argv);
  } catch (error) {
    return handleShellFailure(error instanceof Error ? error : null, scanOutputFormat(argv));
  }
}
