import { CAPCLI_VERSION, EXIT_CODES, type ExitCode, type OutputFormat, TRANSPORT_HEADERS, createCapcliError } from "@capcli/protocol";
import { encodeUtf8 } from "@dyffr/contracts";
import type { TransportApp } from "@dyffr/contracts";
import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
import { buildRemoteCliHelpText } from "./bin-meta.core.js";
import { serveDyffrCli } from "./cli-serve.wire.js";
import { mapSurfaceFailure } from "./failure.wire.js";
import { extractCapcliShellArgs, parseMcpHttpAddr, rejectBannedFlags, scanOutputFormat } from "./flags.core.js";
import { formatControlResult } from "./format.core.js";
import { writeAtomicBytes } from "./fs.adapter.js";
import { resolveInlineJsonArg } from "./inline-json.wire.js";
import { serveMcpAdapter, serveMcpHttpAdapter } from "./mcp-stdio.wire.js";
import { parseMetaAction } from "./meta.core.js";
import { assertTokenCage, pickJsonField, resolveEffectiveTty, resolveSessionId } from "./policy.core.js";
import type { VerbResult } from "./presentation.types.js";
import { writeConfinedClientFile } from "./rpc-client.adapter.js";
import { createRemoteTransportApp, invokeRpcControlVerb } from "./rpc-client.wire.js";
import { resolveRemoteEndpoint } from "./rpc-endpoint.wire.js";
import { createTraceId, readEnvMapValue, registerShutdownHookValue } from "./runtime.adapter.js";
import type { ExtractedShellArgs, RemoteClientContext } from "./shell.types.js";
import { stringWidth, writeStderrPayload, writeStdoutFrame } from "./stdio.adapter.js";

export function runRemoteMcpServer(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  return serveMcpAdapter(app, options);
}

function emitVersion(format: OutputFormat | undefined): ExitCode {
  writeStdoutFrame(format === "json" ? JSON.stringify({ version: CAPCLI_VERSION }) : `capcli ${CAPCLI_VERSION}`);
  return EXIT_CODES.OK;
}

function emitHelp(verb: ExtractedShellArgs["verb"] | undefined, format: OutputFormat | undefined): ExitCode {
  const text = buildRemoteCliHelpText(verb);
  writeStdoutFrame(format === "json" ? JSON.stringify({ verb: verb ?? null, help: text }) : text.trimEnd());
  return EXIT_CODES.OK;
}

function handleRemoteFailure(error: Error | null, format: OutputFormat | undefined): ExitCode {
  const mapped = mapSurfaceFailure(error, createTraceId());
  if (format === "json" && mapped.frame !== undefined) {
    writeStdoutFrame(mapped.frame.json);
    return mapped.exitCode;
  }
  if (mapped.frame !== undefined && mapped.frame.text.length > 0) writeStdoutFrame(mapped.frame.text);
  if (mapped.error !== undefined) writeStderrPayload(mapped.error);
  return mapped.exitCode;
}

const wireStr = (shell: ExtractedShellArgs, key: string): string | undefined =>
  typeof shell.wireArgs[key] === "string" && shell.wireArgs[key].length > 0 ? shell.wireArgs[key] : undefined;

function requireEndpoint(shell: ExtractedShellArgs, ctx: RemoteClientContext): string {
  const endpoint =
    ctx.endpoint !== undefined && ctx.endpoint.length > 0
      ? resolveRemoteEndpoint(ctx.endpoint, ctx.workspaceDir, wireStr(shell, "env"), ctx.env)
      : resolveRemoteEndpoint(wireStr(shell, "rpc_addr"), ctx.workspaceDir, wireStr(shell, "env"), ctx.env);
  if (endpoint === undefined || endpoint.length === 0) {
    throw createCapcliError(
      "E_NEEDS_INPUT",
      `capcli-remote ${shell.verb} requires a daemon endpoint; pass --rpc-addr <endpoint>, set CAPCLI_ENDPOINT, set .capcli-root endpoint, or set .capcli-root profiles and pass --env <profile>`,
      "caller",
      undefined,
      undefined,
      `capcli-remote ${shell.verb} --rpc-addr <endpoint>`,
    );
  }
  return endpoint;
}

function remoteHeaders(
  shell: ExtractedShellArgs,
  effectiveTty: boolean,
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const rawSession = shell.headers[TRANSPORT_HEADERS.SESSION] ?? wireStr(shell, "session");
  const sessionId = resolveSessionId(rawSession, env);
  return {
    ...shell.headers,
    [TRANSPORT_HEADERS.TTY]: effectiveTty ? "1" : "0",
    ...(sessionId !== undefined && shell.headers[TRANSPORT_HEADERS.SESSION] === undefined
      ? { [TRANSPORT_HEADERS.SESSION]: sessionId }
      : {}),
  };
}

async function runRemoteDown(
  shell: ExtractedShellArgs,
  ctx: RemoteClientContext,
  endpoint: string,
  permitToken: string | undefined,
  effectiveTty: boolean,
): Promise<ExitCode> {
  const remote = await invokeRpcControlVerb(endpoint, "down", { mirror: null }, permitToken);
  const result: VerbResult = {
    verb: "down",
    stateModified: remote.state_modified,
    data: { stopped: true },
    nextCommand: "capcli up",
  };
  const pick = wireStr(shell, "pick");
  const picked = pick !== undefined ? { picked: pickJsonField(result.data, pick) } : result.data;
  const jsonText = JSON.stringify(picked);
  const out = wireStr(shell, "out");
  if (out !== undefined) writeConfinedClientFile(out, encodeUtf8(jsonText), ctx.workspaceDir, writeAtomicBytes);
  if (shell.wireArgs["quiet"] !== true) {
    const isJson = shell.format === "json";
    if (out !== undefined) {
      writeStdoutFrame(isJson ? JSON.stringify({ out }) : `out=${JSON.stringify(out)}`);
    } else {
      if (isJson) assertTokenCage("json", encodeUtf8(jsonText).byteLength);
      writeStdoutFrame(
        isJson
          ? jsonText
          : formatControlResult(
              { ...result, data: picked },
              effectiveTty && shell.format !== "compact" && shell.wireArgs["no_color"] !== true,
              stringWidth,
            ),
      );
    }
  }
  return EXIT_CODES.OK;
}

async function serveRemoteMcpHttp(app: TransportApp, mcpAddr: string, permitToken: string | undefined): Promise<void> {
  const handle = await serveMcpHttpAdapter(app, { ...parseMcpHttpAddr(mcpAddr), permitToken });
  let resolveStopped: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  const detach = registerShutdownHookValue(async () => {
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

async function runRemoteMcp(
  shell: ExtractedShellArgs,
  ctx: RemoteClientContext,
  endpoint: string,
  permitToken: string | undefined,
): Promise<ExitCode> {
  const mcpAddr = wireStr(shell, "mcp_addr");
  const app = createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir);
  if (mcpAddr !== undefined) await serveRemoteMcpHttp(app, mcpAddr, permitToken);
  else await runRemoteMcpServer(app, { transport: "stdio" });
  return EXIT_CODES.OK;
}

const assertRemoteVerb = (verb: string): void => {
  if (verb === "init" || verb === "up") {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `capcli-remote cannot run ${verb}; use the full capcli client for local lifecycle verbs`,
      "caller",
      undefined,
      undefined,
      `capcli ${verb}`,
    );
  }
};

export async function runRemoteMain(argv: readonly string[], ctx: RemoteClientContext): Promise<ExitCode> {
  try {
    rejectBannedFlags(argv);
    const meta = parseMetaAction(argv);
    if (meta.kind === "help") return emitHelp(meta.verb, meta.format);
    if (meta.kind === "version") return emitVersion(meta.format);
    const lenient = extractCapcliShellArgs(meta.argv, { allowMissingRequired: true });
    if (lenient.wireArgs["help"] === true) return emitHelp(lenient.verb, lenient.format);
    const shell = resolveInlineJsonArg(extractCapcliShellArgs(meta.argv), ctx.workspaceDir);
    assertRemoteVerb(shell.verb);
    const env = ctx.env ?? readEnvMapValue();
    const permitToken = shell.permitToken ?? ctx.permitToken ?? env["CAPCLI_PERMIT"];
    const effectiveTty = resolveEffectiveTty(ctx.isTty, "human", env);
    const endpoint = requireEndpoint(shell, ctx);
    if (shell.verb === "down") return await runRemoteDown(shell, ctx, endpoint, permitToken, effectiveTty);
    if (shell.verb === "mcp") return await runRemoteMcp(shell, ctx, endpoint, permitToken);
    return await serveDyffrCli(createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir), {
      argv: shell.passthroughArgv,
      isTty: effectiveTty,
      authHeader: permitToken,
      headers: remoteHeaders(shell, effectiveTty, env),
    });
  } catch (error) {
    return handleRemoteFailure(error instanceof Error ? error : null, scanOutputFormat(argv));
  }
}
