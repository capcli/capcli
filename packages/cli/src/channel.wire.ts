import {
  assertTokenCage,
  buildCliHelpTextCore,
  isAgentHarnessEnv,
  mapSurfaceFailure,
  newTraceId,
  normalizeRpcAddrCore,
  pickJsonField,
  readEnvMap,
  readEnvVar,
  readHostUid,
  readOptionalTextFile,
  resolveEffectiveTty,
  resolveInlineJsonArg,
  resolveSessionId,
  resolveStateDir,
  rpcTlsOptionsFromWireCore,
} from "@capcli/client";
import { assertRuntimeEnvConfig, detectStoreIsolation } from "@capcli/engine";
import { CAPCLI_VERSION, EXIT_CODES, type ExitCode, type OutputFormat, TRANSPORT_HEADERS, createCapcliError } from "@capcli/protocol";
import { resolveWorkspaceMirror } from "@capcli/surface";
import { type SurfaceContext, type VerbResult, buildParsedCommandFromTransport } from "@capcli/surface";
import { encodeUtf8 } from "@dyffr/contracts";
import type { ExtractedShellArgs } from "./cli.types.js";
import { extractCapcliShellArgsCore, rejectBannedFlagsCore, scanOutputFormatCore } from "./flags.core.js";
import { formatControlResultCore, formatSurfaceResultCore } from "./format.core.js";
import { dispatchVerb, runUpCommand } from "./lifecycle.wire.js";
import { runCapcliMcpServer, runMcpVerb, withLocalTransportApp } from "./mcp-channel.wire.js";
import { parseMetaActionCore } from "./meta.core.js";
import { probeUnixSocketAdapter, writeConfinedClientFileAdapter } from "./rpc-client.adapter.js";
import { createRemoteTransportApp } from "./rpc-client.wire.js";
import { resolveRpcEndpoint } from "./rpc-endpoint.wire.js";
import {
  registerCliEntrypointAdapter,
  resolvePathAdapter,
  resolveWorkspaceDirAdapter,
  serveDyffrCliAdapter,
  stringWidthAdapter,
  writeAtomicBytesAdapter,
  writeStderrPayloadAdapter,
  writeStdoutFrameAdapter,
} from "./stdio.adapter.js";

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
      ? await runUpCommand({ ...ctx, isTty: effectiveTty }, parsed.options, shell.format, rpcTlsOptionsFromWireCore(shell.wireArgs))
      : await dispatchVerb(ctx, parsed);
  const picked = parsed.options.pick !== undefined ? { picked: pickJsonField(result.data, parsed.options.pick) } : result.data;
  const jsonText = JSON.stringify(picked);
  if (parsed.options.out !== undefined)
    writeConfinedClientFileAdapter(parsed.options.out, encodeUtf8(jsonText), ctx.workspaceDir, writeAtomicBytesAdapter);
  if (!parsed.options.quiet && parsed.verb !== "up") {
    const isJson = shell.format === "json";
    if (parsed.options.out !== undefined) {
      writeStdoutFrameAdapter(isJson ? JSON.stringify({ out: parsed.options.out }) : `out=${JSON.stringify(parsed.options.out)}`);
    } else {
      if (isJson) assertTokenCage("json", encodeUtf8(jsonText).byteLength);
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
  }
  return EXIT_CODES.OK;
}

async function resolveActiveEndpoint(ctx: SurfaceContext, envName?: string, explicitEndpoint?: string): Promise<string | undefined> {
  if (explicitEndpoint !== undefined && explicitEndpoint.length > 0) return normalizeRpcAddrCore(explicitEndpoint, "init");
  if (ctx.endpoint !== undefined) return normalizeRpcAddrCore(ctx.endpoint, "init");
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

const wireString = (shell: ExtractedShellArgs, key: string): string | undefined =>
  typeof shell.wireArgs[key] === "string" ? shell.wireArgs[key] : undefined;

async function dispatchCliCommand(
  rawShell: ExtractedShellArgs,
  ctx: SurfaceContext,
  headers: Readonly<Record<string, string>>,
  effectiveTty: boolean,
  explicitPermit: string | undefined,
  rootKeyPermit: string | undefined,
): Promise<ExitCode> {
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
    return serveDyffrCliAdapter(createRemoteTransportApp(endpoint, explicitPermit, ctx.workspaceDir), {
      argv: shell.passthroughArgv,
      isTty: effectiveTty,
      authHeader: explicitPermit,
      headers,
    });
  }
  return runOfflineCli(shell, ctx, headers, effectiveTty, localPermit, mcpAddr);
}

function emitVersion(format: OutputFormat | undefined): ExitCode {
  writeStdoutFrameAdapter(format === "json" ? JSON.stringify({ version: CAPCLI_VERSION }) : `capcli ${CAPCLI_VERSION}`);
  return EXIT_CODES.OK;
}

function emitHelp(verb: ExtractedShellArgs["verb"] | undefined, format: OutputFormat | undefined): ExitCode {
  const text = buildCliHelpTextCore(verb);
  writeStdoutFrameAdapter(format === "json" ? JSON.stringify({ verb: verb ?? null, help: text }) : text.trimEnd());
  return EXIT_CODES.OK;
}

function withStateDirOverride(shell: ExtractedShellArgs, ctx: SurfaceContext): SurfaceContext {
  const raw = shell.wireArgs["state_dir"];
  if (typeof raw !== "string") return ctx;
  const stateDir = resolvePathAdapter(ctx.workspaceDir, raw);
  return { ...ctx, stateDir, storePath: `${stateDir}/private/capcli.db` };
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
    rejectBannedFlagsCore(argv);
    const meta = parseMetaActionCore(argv);
    if (meta.kind === "help") return emitHelp(meta.verb, meta.format);
    if (meta.kind === "version") return emitVersion(meta.format);
    const lenient = extractCapcliShellArgsCore(meta.argv, { allowMissingRequired: true });
    if (lenient.wireArgs["help"] === true) return emitHelp(lenient.verb, lenient.format);
    const shell = extractCapcliShellArgsCore(meta.argv);
    const effectiveCtx = withStateDirOverride(shell, ctx);
    const env = readEnvMap();
    const explicitPermit = shell.permitToken ?? effectiveCtx.permitToken ?? readEnvVar("CAPCLI_PERMIT");
    const rootKeyPermit =
      explicitPermit === undefined && effectiveCtx.isTty && !isAgentHarnessEnv(env)
        ? readOptionalRootKey(effectiveCtx.stateDir)
        : undefined;
    const effectiveTty = resolveEffectiveTty(effectiveCtx.isTty, "human", env);
    return await dispatchCliCommand(
      shell,
      effectiveCtx,
      resolveCliHeaders(shell, effectiveTty, env),
      effectiveTty,
      explicitPermit,
      rootKeyPermit,
    );
  } catch (error) {
    return handleCliFailure(error instanceof Error ? error : null, scanOutputFormatCore(argv));
  }
}

registerCliEntrypointAdapter((argv, env, isTty) => {
  const workspaceDir = resolveWorkspaceDirAdapter();
  const stateDir = resolveStateDir(env["CAPCLI_STATE_DIR"], workspaceDir);
  return runCliMain(argv, { workspaceDir, stateDir, storePath: `${stateDir}/private/capcli.db`, isTty, hostUid: readHostUid() });
});
