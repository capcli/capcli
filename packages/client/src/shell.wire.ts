import {
  CAPCLI_VERSION,
  CLI_COMMAND_SPECS,
  type CapcliVerb,
  DiagCode,
  EXIT_CODES,
  type ExitCode,
  FROZEN_LIMITS,
  type JcsObject,
  type OutputFormat,
  type RpcRemoteResult,
  SKILL_MD_FILE,
  TRANSPORT_CAPABILITIES,
  TRANSPORT_HEADERS,
  type TransportApp,
  type TransportInvocationResult,
  type VerbResult,
  assertTokenCage,
  buildTransportCommands,
  contractError,
  createCapcliError,
  formatErrLineCore,
  isJcsObject,
  objectEntries,
  parseJcs,
  pickJsonField,
  stripBearerPrefix,
  utf8Bytes,
  wireStr,
} from "@capcli/protocol";
import {
  awaitShutdownStop,
  currentCwd,
  decodeBase64,
  exitProcess,
  fdIsOpen,
  newTraceId,
  readEnvMap,
  readEnvVar,
  resolveAncestorDir,
  stdoutIsTty,
  stringWidth,
  writeAtomicBytes,
  writeFdText,
  writeStderrText,
  writeStdoutText,
} from "@capcli/runtime";
import { validateAxisRequest } from "@dyffr/contracts";
import type { TransportInvocationInput, TransportProgressEvent } from "@dyffr/contracts";
import { HELP_ENV_LINES, helpPageJsonCore, pageHelpTextCore, renderHelpTextCore } from "./cli-help.core.js";
import { parseArgv, parseMcpHttpAddr, resolveClientTty, resolveSessionId, scanOutputFormat, validateInvocation } from "./cli-parse.core.js";
import type { ArgvAction, ClientInvocation, RemoteClientContext, ShellDispatch, TransportAuthOptions } from "./client.types.js";
import { formatControlResult, formatEntitiesTable } from "./format.core.js";
import { serveMcpHttp, serveMcpStdio } from "./mcp.wire.js";
import {
  buildTransportRpcLine,
  deliverBlobPutResult,
  deliverRemoteResult,
  handleRemoteBlobPut,
  resolveInlineJsonArg,
  writeClientFile,
  writeRequestedOutFile,
} from "./rpc-args.wire.js";
import {
  READ_ONLY_COMMANDS,
  RPC_WAIT_TIMEOUT_MS,
  invokeRpcControlVerb,
  invokeRpcSocket,
  mapSurfaceFailure,
  reconcileTransportFailure,
  resolveRemoteEndpoint,
  uploadBlob,
  withClientCorrId,
} from "./rpc.wire.js";

export const writeStderrLine = (line: string): void => {
  writeStderrText(`${line}\n`);
};

export function writePrimaryFrame(text: string): void {
  if (text.length > 0) writeStdoutText(`${text}\n`);
}

export function writeStderrError(payload: {
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean | undefined;
  readonly trace_id?: string | undefined;
}): void {
  writeStderrText(`${JSON.stringify(payload)}\n`);
}

export function resolveProgressFd(): number | null {
  const candidate = readEnvVar("DYFFR_PROGRESS_FD");
  if (candidate === undefined || candidate.length === 0) return null;
  if (!/^[1-9][0-9]*$/.test(candidate))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `Invalid progress fd "${candidate}"`, culprit: "caller" });
  const fd = Number(candidate);
  if (!Number.isSafeInteger(fd) || fd <= 2)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "Progress fd must be >= 3", culprit: "caller" });
  if (!fdIsOpen(fd))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `Progress fd ${String(fd)} is not an open file descriptor`,
      culprit: "caller",
    });
  return fd;
}

export function writeProgressHeartbeat(
  event: TransportProgressEvent,
  options?: { readonly progress_fd?: number | undefined; readonly trace_parent?: string | undefined },
): void {
  const line = `${JSON.stringify({ ...event, trace_id: options?.trace_parent })}\n`;
  const fd = options?.progress_fd;
  if (fd !== undefined && fd > 2) {
    try {
      writeFdText(fd, line);
    } catch {
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `Failed to write progress to fd ${String(fd)}`,
        culprit: "caller",
      });
    }
    return;
  }
  writeStderrText(line);
}

export function emitVersion(format: OutputFormat | undefined): ExitCode {
  writePrimaryFrame(format === "json" ? JSON.stringify({ version: CAPCLI_VERSION }) : `capcli ${CAPCLI_VERSION}`);
  return EXIT_CODES.OK;
}

export function emitHelp(
  verb: CapcliVerb | undefined,
  format: OutputFormat | undefined,
  wire_args: Readonly<Record<string, unknown>> = {},
  remote = false,
): ExitCode {
  const budget = typeof wire_args["budget"] === "number" ? wire_args["budget"] : undefined;
  const after = typeof wire_args["after"] === "string" ? wire_args["after"] : undefined;
  const text = renderHelpTextCore({ verb, remote, envLines: HELP_ENV_LINES });
  if (budget === undefined && after === undefined) {
    writePrimaryFrame(format === "json" ? JSON.stringify({ verb: verb ?? null, help: text }) : text.trimEnd());
    return EXIT_CODES.OK;
  }
  const page = pageHelpTextCore(text, after, budget);
  writePrimaryFrame(format === "json" ? helpPageJsonCore(verb, page.text, page) : page.text);
  return EXIT_CODES.OK;
}

function printTransportResult(
  result: TransportInvocationResult,
  format: string | undefined,
  fields?: readonly string[],
  output?: { readonly quiet: boolean; readonly out_file: string | undefined },
): void {
  if (result.error === undefined && output?.quiet) return;
  if (result.error === undefined && output?.out_file !== undefined) {
    writePrimaryFrame(format === "json" ? JSON.stringify({ out: output.out_file }) : `out=${JSON.stringify(output.out_file)}`);
    return;
  }
  const frame = result.frame;
  let out: string | undefined;
  if (frame !== undefined) {
    if (format === "json") out = frame.json;
    else if (format === "human" && frame.kind === "snapshot" && result.render_entities !== undefined) {
      const table = formatEntitiesTable(result.render_entities, fields);
      const boundary = frame.text.split("\n").at(-1);
      out = boundary?.startsWith("... ") ? `${table}\n${boundary}` : table;
    } else out = frame.text;
  }
  if (out !== undefined && out.length > 0) writePrimaryFrame(out);
  if (result.error === undefined) return;
  if (format === "json") {
    if (frame === undefined) writePrimaryFrame(JSON.stringify(result.error));
    return;
  }
  writeStderrError(result.error);
}

export function handleShellFailure(error: Error | null, format: OutputFormat | undefined): ExitCode {
  const mapped = mapSurfaceFailure(error, newTraceId());
  if (format === "json" && mapped.frame !== undefined) {
    writePrimaryFrame(mapped.frame.json);
    return mapped.exit_code;
  }
  if (mapped.frame !== undefined && mapped.frame.text.length > 0) writePrimaryFrame(mapped.frame.text);
  if (mapped.error !== undefined) writeStderrError(mapped.error);
  return mapped.exit_code;
}

export interface ControlEmitSpec {
  readonly invocation: ClientInvocation;
  readonly workspace_dir: string;
  readonly effective_tty: boolean;
  readonly suppress: boolean;
}

export function emitControlResult(result: VerbResult, spec: ControlEmitSpec): ExitCode {
  const headers = spec.invocation.transport.headers ?? {};
  const pick = headers[TRANSPORT_HEADERS.PICK];
  const out = headers[TRANSPORT_HEADERS.OUT];
  const quiet = headers[TRANSPORT_HEADERS.QUIET] === "true";
  const no_color = headers[TRANSPORT_HEADERS.NO_COLOR] === "true";
  const picked = pick !== undefined ? { picked: pickJsonField(result.data, pick) } : result.data;
  const json_text = JSON.stringify(picked);
  if (out !== undefined) writeClientFile(spec.workspace_dir, out, utf8Bytes(json_text));
  if (!quiet && !spec.suppress) {
    const is_json = spec.invocation.transport.sync.format === "json";
    if (out !== undefined) writePrimaryFrame(is_json ? JSON.stringify({ out }) : `out=${JSON.stringify(out)}`);
    else {
      if (is_json) assertTokenCage("json", utf8Bytes(json_text).byteLength);
      writePrimaryFrame(
        is_json
          ? json_text
          : formatControlResult(
              { ...result, data: picked },
              spec.effective_tty && spec.invocation.transport.sync.format !== "compact" && !no_color,
              stringWidth,
            ),
      );
    }
  }
  return result.ok ? EXIT_CODES.OK : result.failure.exit_code;
}

export interface ServeTransportCliOptions extends TransportAuthOptions {
  readonly is_tty: boolean;
  readonly trace_parent?: string | undefined;
}

export async function serveTransportCli(
  app: TransportApp<TransportInvocationInput, TransportProgressEvent>,
  invocation: ClientInvocation,
  opts: ServeTransportCliOptions,
): Promise<ExitCode> {
  try {
    const cmdSpec = CLI_COMMAND_SPECS.find((cmd) => cmd.verb === invocation.verb);
    const transport = invocation.transport;
    if (cmdSpec === undefined || (cmdSpec.kind !== "query" && cmdSpec.kind !== "mutate"))
      throw contractError(`Unknown command "${invocation.verb}"`);
    const sync = { ...transport.sync, format: transport.sync.format ?? (opts.is_tty ? "human" : "compact") };
    const axis_err = validateAxisRequest(app.capabilities, cmdSpec.kind, sync);
    if (axis_err !== null) throw contractError(axis_err.message);
    for (const req of cmdSpec.required_wire_keys) {
      if (!Object.hasOwn(transport.args, req)) throw contractError(`Missing required flag "--${req.replaceAll("_", "-")}"`);
    }
    const progress_fd = resolveProgressFd() ?? undefined;
    const trace_parent = opts.trace_parent ?? readEnvVar("TRACEPARENT");
    const trace_id = newTraceId();
    if (trace_parent !== undefined && trace_parent.length > 0 && sync.format !== "json")
      writeStderrLine(JSON.stringify({ traceparent: trace_parent, trace_id, command: invocation.verb }));
    const result = await app.invoke(
      {
        ...transport,
        sync,
        traceId: trace_id,
        ...(opts.auth_header !== undefined ? { authHeader: opts.auth_header } : {}),
        headers: opts.headers ?? transport.headers,
      },
      (event) => writeProgressHeartbeat(event, { progress_fd, trace_parent }),
    );
    const out_arg = transport.args["out"];
    printTransportResult(result, sync.format, sync.fields, {
      quiet: opts.headers?.[TRANSPORT_HEADERS.QUIET] === "true" || transport.args["quiet"] === true,
      out_file: typeof out_arg === "string" && out_arg.length > 0 ? out_arg : opts.headers?.[TRANSPORT_HEADERS.OUT],
    });
    return result.exit_code;
  } catch (error) {
    const mapped = mapSurfaceFailure(error instanceof Error ? error : null, newTraceId());
    printTransportResult(mapped, invocation.transport.sync.format === "json" ? "json" : undefined);
    return mapped.exit_code;
  }
}

export function resolveShellHeaders(
  invocation: ClientInvocation,
  effective_tty: boolean,
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const headers = invocation.transport.headers ?? {};
  const session_id = resolveSessionId(headers[TRANSPORT_HEADERS.SESSION], env);
  return {
    ...headers,
    [TRANSPORT_HEADERS.TTY]: effective_tty ? "1" : "0",
    ...(session_id !== undefined && headers[TRANSPORT_HEADERS.SESSION] === undefined ? { [TRANSPORT_HEADERS.SESSION]: session_id } : {}),
  };
}

export async function prepareShellDispatch(
  raw_invocation: ClientInvocation,
  workspace_dir: string,
  ctx_permit_token: string | undefined,
  is_tty: boolean,
  env: Readonly<Record<string, string | undefined>> = readEnvMap(),
): Promise<ShellDispatch> {
  const invocation = await resolveInlineJsonArg(raw_invocation, workspace_dir);
  const effective_tty = resolveClientTty(is_tty, env);
  return {
    invocation,
    env,
    permit_token: invocation.permit_token ?? ctx_permit_token ?? env["CAPCLI_PERMIT"],
    effective_tty,
    headers: resolveShellHeaders(invocation, effective_tty, env),
  };
}

export async function runMcpWithApp(
  app: TransportApp<TransportInvocationInput, TransportProgressEvent>,
  mcp_addr: string | undefined,
  permit_token: string | undefined,
): Promise<void> {
  if (mcp_addr === undefined) {
    await serveMcpStdio(app, { transport: "stdio", ...(permit_token !== undefined ? { auth_header: permit_token } : {}) });
    return;
  }
  const handle = await serveMcpHttp(app, { ...parseMcpHttpAddr(mcp_addr), permit_token });
  await awaitShutdownStop(handle);
}

export async function serveShellApp(
  app: TransportApp<TransportInvocationInput, TransportProgressEvent>,
  dispatch: ShellDispatch,
): Promise<ExitCode> {
  if (dispatch.invocation.verb === "mcp") {
    await runMcpWithApp(app, wireStr(dispatch.invocation.cli_args, "mcp_addr"), dispatch.permit_token);
    return 0;
  }
  return serveTransportCli(app, dispatch.invocation, {
    is_tty: dispatch.effective_tty,
    auth_header: dispatch.permit_token,
    headers: dispatch.headers,
  });
}

export interface ShellMainSpec {
  readonly remote?: boolean | undefined;
  readonly dispatch: (invocation: ClientInvocation, argv: readonly string[]) => Promise<ExitCode>;
}

const emitEarlyExit = (action: Exclude<ArgvAction, { readonly kind: "run" }>, remote: boolean | undefined): ExitCode =>
  action.kind === "help"
    ? emitHelp(action.verb, action.format, { budget: action.budget, after: action.after }, remote === true)
    : emitVersion(action.format);

type ParsedArgv = { readonly kind: "run"; readonly invocation: ClientInvocation } | { readonly kind: "exit"; readonly code: ExitCode };

const runWithEarlyExit = async <TCode extends number>(
  argv: readonly string[],
  remote: boolean | undefined,
  swallowParseError: boolean,
  run: (invocation: ClientInvocation | undefined) => Promise<TCode>,
): Promise<TCode | ExitCode> => {
  let parsed: ParsedArgv;
  try {
    const action = parseArgv(argv, { allow_missing_required: true });
    parsed = action.kind === "run" ? { kind: "run", invocation: action.invocation } : { kind: "exit", code: emitEarlyExit(action, remote) };
  } catch (error) {
    if (!swallowParseError) throw error;
    return run(undefined);
  }
  return parsed.kind === "exit" ? parsed.code : run(parsed.invocation);
};

export async function runShellMain(argv: readonly string[], spec: ShellMainSpec): Promise<ExitCode> {
  try {
    return await runWithEarlyExit(argv, spec.remote, false, async (invocation) => {
      if (invocation === undefined) return EXIT_CODES.OK;
      validateInvocation(invocation);
      return spec.dispatch(invocation, argv);
    });
  } catch (error) {
    return handleShellFailure(error instanceof Error ? error : null, scanOutputFormat(argv));
  }
}

export interface BinSpec {
  readonly package_name: string;
  readonly remote?: boolean | undefined;
  readonly run: (argv: readonly string[]) => Promise<number>;
}

export async function runBinMain(argv: readonly string[], spec: BinSpec): Promise<number> {
  try {
    return await runWithEarlyExit(argv, spec.remote, true, () => spec.run(argv));
  } catch (error) {
    const missing = /Cannot find (?:module|package) ['"]([^'"]+)['"]/.exec(error instanceof Error ? error.message : "")?.[1];
    if (missing === undefined) throw error;
    const message = `missing dependency ${missing}; reinstall ${spec.package_name} with its dependencies`;
    if (scanOutputFormat(argv) === "json") writeStdoutText(`${JSON.stringify({ code: DiagCode.E_IO_UPSTREAM, message })}\n`);
    else writeStderrText(`${formatErrLineCore(DiagCode.E_IO_UPSTREAM, message)}\n`);
    return 1;
  }
}

export function startBin(is_main: boolean, argv: readonly string[], spec: BinSpec): void {
  if (!is_main || readEnvVar("BUN_BE_BUN") === "1") return;
  void runBinMain(argv, spec).then((code) => exitProcess(code));
}

export function startRemoteBin(is_main: boolean, argv: readonly string[]): void {
  startBin(is_main, argv, {
    package_name: "@capcli/client",
    remote: true,
    run: async (run_argv) =>
      runRemoteMain(run_argv, {
        workspace_dir: resolveAncestorDir(currentCwd(), ".capcli-root"),
        is_tty: stdoutIsTty(),
        env: readEnvMap(),
      }),
  });
}

type InvokeControlVerb = (endpoint: string, verb: string, payload: JcsObject, permit_token?: string) => Promise<RpcRemoteResult>;

export async function syncRemoteWorktree(
  invoke_control_verb: InvokeControlVerb,
  endpoint: string,
  permit_token: string | undefined,
  workspace_dir: string,
  bundle_sha?: string,
): Promise<Readonly<Record<string, string>>> {
  const synced = await invoke_control_verb(endpoint, "worktree_sync", bundle_sha ? { bundle_sha } : {}, permit_token);
  if (!isJcsObject(synced.data)) return {};
  const dts = typeof synced.data["contracts_dts"] === "string" ? synced.data["contracts_dts"] : "";
  if (dts.length > 0) writeAtomicBytes(`${workspace_dir}/.capcli/worktree/contracts.d.ts`, utf8Bytes(dts), { mode: 0o644, dirMode: 0o755 });
  const files: Record<string, string> = {};
  if (isJcsObject(synced.data["client_files"])) {
    for (const [path, b64] of objectEntries(synced.data["client_files"])) {
      if (typeof b64 === "string") files[path] = b64;
    }
  }
  return files;
}

export async function handleRemoteOkResult(args: {
  readonly invoke_control_verb: InvokeControlVerb;
  readonly endpoint: string;
  readonly permit_token: string | undefined;
  readonly workspace_dir: string;
  readonly input: TransportInvocationInput;
  readonly res: TransportInvocationResult;
  readonly client_files: Readonly<Record<string, string>>;
}): Promise<void> {
  const { invoke_control_verb, endpoint, permit_token, workspace_dir, input, res, client_files } = args;
  const read_only = READ_ONLY_COMMANDS.includes(input.command);
  if ((input.command === "verify" || input.command === "apply") && res.frame !== undefined) {
    const meta = parseJcs(res.frame.json);
    const bundle_sha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
    const keep_skill_md = input.args["contracts_only"] === true || input.args["no_surface"] === true;
    const synced_files = await syncRemoteWorktree(invoke_control_verb, endpoint, permit_token, workspace_dir, bundle_sha);
    for (const [path, b64] of objectEntries(synced_files)) {
      if (!keep_skill_md || path !== SKILL_MD_FILE) writeClientFile(workspace_dir, path, decodeBase64(b64));
    }
  }
  if (!read_only) {
    for (const [path, b64] of objectEntries(client_files)) writeClientFile(workspace_dir, path, decodeBase64(b64));
  }
  if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json, workspace_dir, read_only ? undefined : client_files);
}

export function createRemoteTransportApp(
  endpoint: string,
  permit_token: string | undefined,
  workspace_dir: string,
): TransportApp<TransportInvocationInput, TransportProgressEvent> {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: buildTransportCommands(),
    invoke: async (raw_input: TransportInvocationInput): Promise<TransportInvocationResult> => {
      const input = withClientCorrId(raw_input);
      try {
        const req_token = stripBearerPrefix(input.authHeader) ?? permit_token;
        if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
          const blob = await handleRemoteBlobPut(
            (scope_key, bytes, mime) => uploadBlob(endpoint, req_token, scope_key, bytes, mime),
            workspace_dir,
            input,
            input.args["arg"],
          );
          return deliverBlobPutResult(input, blob, workspace_dir);
        }
        const line = await buildTransportRpcLine(endpoint, req_token, workspace_dir, input);
        const raw = await invokeRpcSocket(
          endpoint,
          line,
          input.args["wait"] === true ? { timeout_ms: RPC_WAIT_TIMEOUT_MS, wait_deadline: true } : undefined,
        );
        return await deliverRemoteResult(input, raw, workspace_dir, READ_ONLY_COMMANDS.includes(input.command), (res, client_files) =>
          handleRemoteOkResult({
            invoke_control_verb: invokeRpcControlVerb,
            endpoint,
            permit_token: req_token,
            workspace_dir,
            input,
            res,
            client_files,
          }),
        );
      } catch (error) {
        return mapSurfaceFailure(reconcileTransportFailure(error instanceof Error ? error : null, input), input.traceId || newTraceId());
      }
    },
  };
}

function requireEndpoint(invocation: ClientInvocation, ctx: RemoteClientContext): string {
  const explicit = ctx.endpoint !== undefined && ctx.endpoint.length > 0 ? ctx.endpoint : wireStr(invocation.cli_args, "rpc_addr");
  const endpoint = resolveRemoteEndpoint(explicit, ctx.workspace_dir, invocation.transport.headers?.[TRANSPORT_HEADERS.ENV], ctx.env);
  if (endpoint === undefined || endpoint.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `capcli-remote ${invocation.verb} requires a daemon endpoint; pass --rpc-addr <endpoint>, set CAPCLI_ENDPOINT, set .capcli-root endpoint, or set .capcli-root profiles and pass --env <profile>`,
      culprit: "caller",
      next_command: `capcli-remote ${invocation.verb} --rpc-addr <endpoint>`,
    });
  return endpoint;
}

export async function runRemoteMain(argv: readonly string[], ctx: RemoteClientContext): Promise<ExitCode> {
  return runShellMain(argv, {
    remote: true,
    dispatch: async (raw_invocation) => {
      const dispatch = await prepareShellDispatch(raw_invocation, ctx.workspace_dir, ctx.permit_token, ctx.is_tty, ctx.env);
      const { invocation } = dispatch;
      if (invocation.verb === "init" || invocation.verb === "up")
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `capcli-remote cannot run ${invocation.verb}; use the full capcli client for local lifecycle verbs`,
          culprit: "caller",
          next_command: `capcli ${invocation.verb}`,
        });
      const endpoint = requireEndpoint(invocation, ctx);
      if (invocation.verb === "down") {
        const remote = await invokeRpcControlVerb(endpoint, "down", { mirror: null }, dispatch.permit_token);
        return emitControlResult(
          { ok: true, verb: "down", state_modified: remote.state_modified, data: { stopped: true }, next_command: "capcli up" },
          { invocation, workspace_dir: ctx.workspace_dir, effective_tty: dispatch.effective_tty, suppress: false },
        );
      }
      const app = createRemoteTransportApp(endpoint, dispatch.permit_token, ctx.workspace_dir);
      const exit_code = await serveShellApp(app, dispatch);
      return invocation.verb === "mcp" ? EXIT_CODES.OK : exit_code;
    },
  });
}
