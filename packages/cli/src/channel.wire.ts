import { detectStoreIsolation } from "@capcli/engine";
import {
  CAPCLI_VERSION,
  EXIT_CODES,
  type ExitCode,
  type OutputFormat,
  TRANSPORT_HEADERS,
  buildHelpText,
  createCapcliError,
  resolveCommandSpec,
} from "@capcli/protocol";
import {
  type SurfaceContext,
  type VerbResult,
  assertTokenCage,
  buildParsedCommandFromTransport,
  isAgentHarnessEnv,
  mapSurfaceFailure,
  newTraceId,
  pickJsonField,
  readEnvMap,
  readEnvVar,
  readHostUid,
  readOptionalTextFile,
  resolveEffectiveTty,
  resolveSessionId,
  resolveStateDir,
} from "@capcli/surface";
import { encodeUtf8 } from "@dyffr/contracts";
import type { ExtractedShellArgs } from "./cli.types";
import { extractCapcliShellArgsCore, rejectBannedFlagsCore, scanOutputFormatCore, wantsVersionCore } from "./flags.core";
import { formatControlResultCore, formatSurfaceResultCore } from "./format.core";
import { dispatchVerb, runUpCommand } from "./lifecycle.wire";
import { runCapcliMcpServer, runMcpVerb, withLocalTransportApp } from "./mcp-channel.wire";
import { probeUnixSocketAdapter, writeConfinedClientFileAdapter } from "./rpc-client.adapter";
import { createRemoteTransportApp } from "./rpc-client.wire";
import { resolveRpcEndpoint } from "./rpc-endpoint.wire";
import {
  registerCliEntrypointAdapter,
  resolveWorkspaceDirAdapter,
  serveDyffrCliAdapter,
  stringWidthAdapter,
  writeAtomicBytesAdapter,
  writeStderrPayloadAdapter,
  writeStdoutFrameAdapter,
} from "./stdio.adapter";

export { runCapcliMcpServer };

const onCliWatchTick = (result: VerbResult): void => writeStdoutFrameAdapter(formatSurfaceResultCore(result, true, stringWidthAdapter));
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
      ? await runUpCommand({ ...ctx, isTty: effectiveTty }, parsed.options, shell.format)
      : await dispatchVerb(ctx, parsed);
  const picked = parsed.options.pick !== undefined ? { picked: pickJsonField(result.data, parsed.options.pick) } : result.data;
  const jsonText = JSON.stringify(picked);
  if (parsed.options.out !== undefined)
    writeConfinedClientFileAdapter(parsed.options.out, encodeUtf8(jsonText), ctx.workspaceDir, writeAtomicBytesAdapter);
  if (!parsed.options.quiet && parsed.verb !== "up") {
    const isJson = shell.format === "json";
    if (isJson && parsed.options.out === undefined) assertTokenCage("json", encodeUtf8(jsonText).byteLength);
    writeStdoutFrameAdapter(
      isJson
        ? jsonText
        : formatControlResultCore(
            { ...result, data: picked },
            effectiveTty && shell.format !== "compact" && parsed.options.noColor !== true,
            stringWidthAdapter,
          ),
    );
  }
  return EXIT_CODES.OK;
}

async function resolveActiveEndpoint(ctx: SurfaceContext, envName?: string): Promise<string | undefined> {
  if (ctx.endpoint !== undefined) return ctx.endpoint;
  const configured = resolveRpcEndpoint(ctx.stateDir, undefined, ctx.workspaceDir, envName);
  if (configured.startsWith("http://") || configured.startsWith("https://")) return configured;
  return (await probeUnixSocketAdapter(configured)) ? configured : undefined;
}

async function runOfflineCli(
  shell: ExtractedShellArgs,
  ctx: SurfaceContext,
  headers: Readonly<Record<string, string>>,
  effectiveTty: boolean,
  localPermit: string | undefined,
  mcpAddr: string | undefined,
): Promise<ExitCode> {
  if (detectStoreIsolation(ctx.storePath) === "host-confined" && shell.verb !== "verify") {
    throw createCapcliError(
      "E_NEEDS_INPUT",
      "daemon offline in host-confined mode; connect via CAPCLI_ENDPOINT or start capcli up",
      "caller",
      undefined,
      undefined,
      "capcli up",
    );
  }
  if (shell.verb === "mcp") return runMcpVerb(ctx, undefined, localPermit, mcpAddr);
  return withLocalTransportApp(
    { ...ctx, endpoint: undefined, permitToken: localPermit, onWatchTick: onCliWatchTick },
    localPermit,
    headers,
    effectiveTty,
    (app) => serveDyffrCliAdapter(app, { argv: shell.passthroughArgv, isTty: effectiveTty, authHeader: localPermit, headers }),
  );
}

async function dispatchCliCommand(
  shell: ExtractedShellArgs,
  ctx: SurfaceContext,
  headers: Readonly<Record<string, string>>,
  effectiveTty: boolean,
  explicitPermit: string | undefined,
  rootKeyPermit: string | undefined,
): Promise<ExitCode> {
  const localPermit = explicitPermit ?? rootKeyPermit;
  if (shell.verb === "init" || shell.verb === "up")
    return runLifecycleCli(shell, { ...ctx, permitToken: localPermit }, effectiveTty, headers);
  const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
  const endpoint = await resolveActiveEndpoint(ctx, envName);
  const mcpAddr = typeof shell.wireArgs["mcp_addr"] === "string" ? shell.wireArgs["mcp_addr"] : undefined;
  const permitForEndpoint = endpoint !== undefined && endpoint !== `${ctx.stateDir}/public/capcli.sock` ? explicitPermit : localPermit;
  if (shell.verb === "down") return runLifecycleCli(shell, { ...ctx, endpoint, permitToken: permitForEndpoint }, effectiveTty, headers);
  if (shell.verb === "mcp" && endpoint !== undefined) return runMcpVerb(ctx, endpoint, permitForEndpoint, mcpAddr);
  if (endpoint !== undefined) {
    return serveDyffrCliAdapter(createRemoteTransportApp(endpoint, explicitPermit, ctx.workspaceDir), {
      argv: shell.passthroughArgv,
      isTty: effectiveTty,
      authHeader: explicitPermit,
      headers,
    });
  }
  return runOfflineCli(shell, ctx, headers, effectiveTty, localPermit, mcpAddr);
}

const wantsHelp = (argv: readonly string[]): boolean => {
  if (argv.length === 0 || argv[0] === "help") return true;
  const end = argv.indexOf("--");
  return (end === -1 ? argv : argv.slice(0, end)).some((t) => t === "--help" || t === "-h");
};

function emitVersion(argv: readonly string[]): ExitCode {
  writeStdoutFrameAdapter(scanOutputFormatCore(argv) === "json" ? JSON.stringify({ version: CAPCLI_VERSION }) : `capcli ${CAPCLI_VERSION}`);
  return EXIT_CODES.OK;
}

function emitHelpForVerb(argv: readonly string[]): ExitCode {
  const verbArg = argv[0];
  const verbSpec =
    verbArg !== undefined && verbArg !== "--help" && verbArg !== "-h" && verbArg !== "help" ? resolveCommandSpec(verbArg) : undefined;
  writeStdoutFrameAdapter(buildHelpText(verbSpec?.verb));
  return EXIT_CODES.OK;
}

const resolveCliHeaders = (
  shell: ExtractedShellArgs,
  effectiveTty: boolean,
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> => {
  const rawSession =
    shell.headers[TRANSPORT_HEADERS.SESSION] ?? (typeof shell.wireArgs["session"] === "string" ? shell.wireArgs["session"] : undefined);
  const sessionId = resolveSessionId(rawSession, env);
  return {
    ...shell.headers,
    [TRANSPORT_HEADERS.TTY]: effectiveTty ? "1" : "0",
    ...(sessionId !== undefined && shell.headers[TRANSPORT_HEADERS.SESSION] === undefined
      ? { [TRANSPORT_HEADERS.SESSION]: sessionId }
      : {}),
  };
};

function handleCliFailure(error: Error | null, format: OutputFormat | undefined): ExitCode {
  const mapped = mapSurfaceFailure(error, newTraceId());
  if (format === "json" && mapped.frame !== undefined) {
    writeStdoutFrameAdapter(mapped.frame.json);
    return mapped.exitCode;
  }
  if (mapped.frame !== undefined && mapped.frame.text.length > 0) writeStdoutFrameAdapter(mapped.frame.text);
  if (mapped.error !== undefined) writeStderrPayloadAdapter(mapped.error);
  return mapped.exitCode;
}

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  try {
    if (wantsHelp(argv)) return emitHelpForVerb(argv);
    if (wantsVersionCore(argv)) return emitVersion(argv);
    rejectBannedFlagsCore(argv);
    const shell = extractCapcliShellArgsCore(argv);
    const env = readEnvMap();
    const explicitPermit = shell.permitToken ?? ctx.permitToken ?? readEnvVar("CAPCLI_PERMIT");
    const rootKeyPermit =
      explicitPermit === undefined && ctx.isTty && !isAgentHarnessEnv(env) ? readOptionalRootKey(ctx.stateDir) : undefined;
    const effectiveTty = resolveEffectiveTty(ctx.isTty, "human", env);
    return await dispatchCliCommand(shell, ctx, resolveCliHeaders(shell, effectiveTty, env), effectiveTty, explicitPermit, rootKeyPermit);
  } catch (error) {
    return handleCliFailure(error instanceof Error ? error : null, scanOutputFormatCore(argv));
  }
}

registerCliEntrypointAdapter((argv, env, isTty) => {
  const workspaceDir = resolveWorkspaceDirAdapter();
  const stateDir = resolveStateDir(env["CAPCLI_STATE_DIR"], workspaceDir);
  return runCliMain(argv, { workspaceDir, stateDir, storePath: `${stateDir}/private/capcli.db`, isTty, hostUid: readHostUid() });
});
