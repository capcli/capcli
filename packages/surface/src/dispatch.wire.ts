import {
  type EngineStore,
  assertEnvMatch,
  assertInstanceConfigNoDrift,
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  authenticatePermit,
  matchPermitRightCore,
  narrowScopeKey,
  openEngineStore,
  readActiveRegistry,
} from "@capcli/engine";
import {
  type AuthenticatedPermit,
  CLI_FLAG_SPECS,
  CapcliDomainError,
  type CapcliTransportVerb,
  type CapcliVerb,
  type CliCommandSpec,
  DATA_SUBCOMMANDS,
  DiagCode,
  type JcsObject,
  type JcsValue,
  PERMIT_SUBCOMMANDS,
  type ParsedCommand,
  type SharedCommandOptions,
  type SourceArchive,
  TRANSPORT_HEADERS,
  type VerbResult,
  axisFlagFieldsCore,
  buildDivergenceConflict,
  createCapcliError,
  fromEntries,
  isOutputFormat,
  objectEntries,
  pageHelpTextCore,
  parsedCommandOfWireCore,
  pickOneOf,
  positionalKeysForCore,
  renderHelpTextCore,
  resolveEffectiveTty,
  resolveSessionId,
  suggestionSuffix,
  toJcsValue,
  validateCliFlagValueCore,
  validateTransportArgs,
  validateVerbArgs,
} from "@capcli/protocol";
import { detectStoreIsolation, fileExists, nowMs, readEnvMap, writeStderrJsonLog } from "@capcli/runtime";
import type { AxisFlags, TransportInvocationInput } from "@dyffr/contracts";
import { runCapsSyncCycle } from "./caps-sync.wire.js";
import { runDataVerb } from "./data.wire.js";
import { DENIAL_CODES, recordDenialForFailure } from "./denial.wire.js";
import { checkEmitPreFlight, runPostEmitSyncFrame } from "./emit-sync.wire.js";
import { runEmitVerb } from "./emit.wire.js";
import { runInitVerb } from "./init.wire.js";
import { runInspectTargetProjection } from "./inspect.wire.js";
import { resolveWorkspaceMirror } from "./mirror-sync.wire.js";
import { runPermitVerb } from "./permit.wire.js";
import { runQueryCycle } from "./query-sync.wire.js";
import { runStatusVerb } from "./status-verb.wire.js";
import { openExistingStore } from "./store-open.wire.js";
import { runApplyVerb } from "./surface-apply.wire.js";
import {
  assertExternalViewQueryableCore,
  assertSyncFlagsAllowedCore,
  okTransportOutcomeCore,
  resolveTransportAuthTokenCore,
  resolveTransportCommandSpecCore,
} from "./surface-policy.core.js";
import { runVerifyVerb } from "./surface-verify.wire.js";
import type { RemoteControlRpc, SurfaceContext } from "./surface.types.js";
import type { CapcliTransportDeps, CommandRunOutcome, EmitPreFlightResult, VerbRouteEnv } from "./transport.types.js";

function headerWireOf(verb: CapcliVerb, input: TransportInvocationInput): Record<string, JcsValue> {
  const wire: Record<string, JcsValue> = {};
  for (const [key, raw] of objectEntries(input.headers ?? {})) {
    const spec = CLI_FLAG_SPECS.find((candidate) => candidate.header_key === key);
    if (spec === undefined) continue;
    wire[spec.wire_key] = validateCliFlagValueCore(spec, raw, verb);
  }
  return wire;
}

function parsedOfTransport(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
  const positional: string[] = [];
  for (const key of positionalKeysForCore(verb)) {
    const value = input.args[key];
    if (typeof value === "string" && value.length > 0) positional.push(value);
  }
  const wire: JcsObject = { ...headerWireOf(verb, input), ...input.args };
  return parsedCommandOfWireCore(verb, positional, wire);
}

export function buildParsedCommandFromTransport(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
  const cliOnlyKeys = new Set(CLI_FLAG_SPECS.filter((spec) => spec.cli_only === true).map((spec) => spec.wire_key));
  const args = fromEntries(objectEntries(input.args).filter(([key]) => !cliOnlyKeys.has(key)));
  const stripped: TransportInvocationInput = { ...input, args };
  validateTransportArgs(verb, stripped);
  return parsedOfTransport(verb, stripped);
}

export function parseTransportInvocationCore(
  verb: CapcliVerb,
  input: TransportInvocationInput,
): { readonly parsed: ParsedCommand; readonly sync: AxisFlags } {
  const sync = validateTransportArgs(verb, input);
  const parsed = parsedOfTransport(verb, input);
  const str = (key: string): string | undefined => (typeof sync[key] === "string" ? sync[key] : undefined);
  const axis: AxisFlags = {
    ...axisFlagFieldsCore(sync),
    ...(isOutputFormat(sync["format"]) ? { format: sync["format"] } : {}),
    ...(str("ifState") !== undefined ? { ifState: str("ifState") } : {}),
  };
  return { parsed, sync: axis };
}

export function buildPagedHelpResult(verb: CapcliVerb, sync: AxisFlags): VerbResult {
  const page = pageHelpTextCore(renderHelpTextCore({ verb }), sync.after, sync.budget);
  const help = page.text.slice(0, page.text.lastIndexOf("\n"));
  return {
    ok: true,
    verb,
    stateModified: false,
    data: { verb, help_offset: page.offset, help_next_offset: page.nextOffset, help_total_lines: page.totalLines },
    syncFrame: {
      kind: "snapshot",
      token: null,
      text: page.text,
      json: JSON.stringify({
        verb,
        help,
        help_offset: page.offset,
        help_next_offset: page.nextOffset,
        help_total_lines: page.totalLines,
      }),
    },
    nextCommand: `capcli ${verb} --help`,
  };
}

function assertPositionalLimit(parsed: ParsedCommand): void {
  const maxByVerb: Readonly<Record<string, number>> = { status: 0, permit: 2, data: 2, emit: 2 };
  const maxPositional = maxByVerb[parsed.verb] ?? 1;
  if (parsed.positional.length > maxPositional)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unexpected positional argument ${JSON.stringify(parsed.positional[maxPositional])} for ${parsed.verb}`,
      culprit: "caller",
    });
}

function dispatchSubVerb<S extends string>(input: {
  readonly subcommands: readonly S[];
  readonly label: string;
  readonly target: string;
  readonly run: (sub: S) => Promise<VerbResult> | VerbResult;
}): Promise<VerbResult> | VerbResult {
  const sub = pickOneOf(input.subcommands, input.target);
  if (sub === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unknown ${input.label} subcommand ${JSON.stringify(input.target)}${suggestionSuffix(input.target, input.subcommands)}; valid subcommands: ${input.subcommands.join(", ")}`,
    });
  return input.run(sub);
}

export function dispatchControlVerb(
  store: EngineStore,
  ctx: SurfaceContext,
  parsed: ParsedCommand,
  remoteArchive?: SourceArchive,
): Promise<VerbResult> | VerbResult {
  assertPositionalLimit(parsed);
  const target = parsed.positional[0] ?? "";
  const arg2 = parsed.positional[1] ?? "";
  switch (parsed.verb) {
    case "status":
      return runStatusVerb(store, ctx, parsed.options);
    case "emit":
      return runEmitVerb(store, target, arg2, ctx, parsed.options);
    case "verify":
      return runVerifyVerb(
        store,
        ctx,
        { ...parsed.options, slice: parsed.options.slice ?? (target.length > 0 ? target : undefined) },
        remoteArchive,
      );
    case "apply":
      return runApplyVerb(store, ctx, parsed.options, target);
    case "permit":
      return dispatchSubVerb({
        subcommands: PERMIT_SUBCOMMANDS,
        label: "permit",
        target,
        run: (sub) => runPermitVerb(store, ctx, sub, arg2, parsed.options),
      });
    case "data":
      return dispatchSubVerb({
        subcommands: DATA_SUBCOMMANDS,
        label: "data",
        target,
        run: (sub) => runDataVerb(store, ctx, sub, arg2, parsed.options),
      });
    default:
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${parsed.verb} is not a control verb` });
  }
}

function assertRootOnlyViewScope(deps: CapcliTransportDeps, viewId: string, auth: AuthenticatedPermit): void {
  const entry = auth.scope_key === "*" ? undefined : readActiveRegistry(deps.store)?.views[viewId];
  const rootOnly = viewId === "pending_applies" || entry?.root_only === true;
  if (auth.scope_key !== "*" && rootOnly)
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: `view ${viewId} is root-only and requires root scope` });
}

async function runQueryInspectVerb(
  env: VerbRouteEnv,
  verb: Extract<CapcliTransportVerb, "query" | "inspect">,
  targetArg: string,
): Promise<VerbResult> {
  const { deps, input, parsed, auth, effectiveTty } = env;
  if (targetArg.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `missing <target>; usage: capcli ${verb} <target>`,
      culprit: "caller",
      nextCommand: `capcli ${verb} <target>`,
    });
  const readScope = narrowScopeKey(auth.scope_key, parsed.options.scope_key);
  if (verb === "query") {
    assertExternalViewQueryableCore(readActiveRegistry(deps.store), targetArg);
    assertRootOnlyViewScope(deps, targetArg, auth);
    if (!matchPermitRightCore(auth.rights, `view:${targetArg}`))
      throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `missing right view:${targetArg}` });
    return runQueryCycle({
      deps,
      input,
      verb,
      viewId: targetArg,
      inspectParams: {},
      principal: auth.principal,
      scopeKey: readScope,
      effectiveTty,
    });
  }
  const dispatched = runInspectTargetProjection(deps.store, auth, targetArg, parsed.verb === "inspect" ? parsed.options : {}, input.sync);
  if (dispatched.kind === "result") return dispatched.result;
  assertRootOnlyViewScope(deps, dispatched.viewId, auth);
  return runQueryCycle({
    deps,
    input,
    verb,
    viewId: dispatched.viewId,
    inspectParams: dispatched.params,
    principal: auth.principal,
    scopeKey: readScope,
    effectiveTty,
    limit: dispatched.limit,
  });
}

export function assertOfflineDispatchAllowed(storePath: string, verb: string): void {
  if (verb === "verify" || detectStoreIsolation(storePath) !== "host-confined") return;
  throw createCapcliError({
    code: DiagCode.E_NEEDS_INPUT,
    remedy: "daemon offline in host-confined mode; connect via CAPCLI_ENDPOINT or start capcli up",
    culprit: "caller",
    nextCommand: "capcli up",
  });
}

const TRANSPORT_ONLY_VERBS: readonly string[] = Object.freeze(["up", "mcp", "query", "inspect"]);

async function routeDownVerb(
  ctx: SurfaceContext,
  parsed: Extract<ParsedCommand, { verb: "down" }>,
  permitToken: string | undefined,
  rpc: RemoteControlRpc,
): Promise<VerbResult> {
  if (ctx.endpoint === undefined)
    return { ok: true, verb: "down", stateModified: false, data: { stopped: false }, nextCommand: "capcli up" };
  const mirror = resolveWorkspaceMirror(ctx.workspaceDir, parsed.options.mirror);
  try {
    const remote = await rpc.invokeControlVerb(ctx.endpoint, "down", { mirror: mirror ?? null }, permitToken);
    return { ok: true, verb: "down", stateModified: remote.state_modified, data: { stopped: true }, nextCommand: "capcli up" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/unreachable; request not sent|ECONNREFUSED|ENOENT/.test(msg))
      return { ok: true, verb: "down", stateModified: false, data: { stopped: false }, nextCommand: "capcli up" };
    throw err;
  }
}

async function routeRemoteLifecycleVerb(
  ctx: SurfaceContext,
  parsed: ParsedCommand,
  permitToken: string | undefined,
  rpc: RemoteControlRpc,
): Promise<VerbResult | undefined> {
  if (parsed.verb === "init") return runInitVerb(ctx, parsed.options, parsed.positional, rpc);
  if (parsed.verb === "down") return routeDownVerb(ctx, parsed, permitToken, rpc);
  if (TRANSPORT_ONLY_VERBS.includes(parsed.verb)) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${parsed.verb} routes through daemon/TransportApp` });
  }
  return undefined;
}

const isRestoreVerb = (parsed: ParsedCommand): boolean => parsed.verb === "data" && parsed.positional[0] === "restore";

function assertExistingStoreDispatch(ctx: SurfaceContext, parsed: ParsedCommand, store: EngineStore): void {
  if (!isRestoreVerb(parsed)) {
    assertRuntimeEnvConfig();
    assertInstanceConfigNoDrift(store, ctx.stateDir);
    assertWorkspaceSystemManifest(ctx.workspaceDir);
  }
  if (isRestoreVerb(parsed) && !parsed.options.dry_run && !parsed.options.confirm)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "data restore requires --dry-run or --confirm" });
  if (isRestoreVerb(parsed) && !parsed.options.dry_run)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "stop daemon with capcli down before restore" });
}

function assertLocalStoreConfig(ctx: SurfaceContext, parsed: ParsedCommand, store: EngineStore): void {
  assertRuntimeEnvConfig();
  assertInstanceConfigNoDrift(store, ctx.stateDir);
  assertWorkspaceSystemManifest(ctx.workspaceDir);
  assertEnvMatch(store, parsed.options.env);
}

export async function dispatchVerb(
  ctx: SurfaceContext,
  parsed: ParsedCommand,
  rpc: RemoteControlRpc,
  existingStore?: EngineStore,
): Promise<VerbResult> {
  const optionsWire: JcsObject = fromEntries(
    objectEntries({ ...parsed.options })
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, toJcsValue(value)]),
  );
  validateVerbArgs(parsed.verb, parsed.positional, optionsWire);
  const permitToken = ctx.permitToken ?? parsed.options.permit;
  const routed = await routeRemoteLifecycleVerb(ctx, parsed, permitToken, rpc);
  if (routed !== undefined) return routed;
  if (existingStore !== undefined) {
    assertExistingStoreDispatch(ctx, parsed, existingStore);
    return dispatchControlVerb(existingStore, { ...ctx, permitToken }, parsed);
  }
  const restore = isRestoreVerb(parsed);
  const store = restore
    ? openEngineStore(ctx.storePath, { kind: "bootstrap", mustExist: true })
    : openExistingStore(ctx, parsed.options.env);
  let storeOpen = true;
  let preAuth = ctx.preAuth;
  try {
    if (restore) {
      preAuth = authenticatePermit(store, { bearerToken: permitToken, hostUid: ctx.hostUid }, nowMs());
      storeOpen = false;
      store.close();
    } else if (fileExists(ctx.storePath)) {
      assertLocalStoreConfig(ctx, parsed, store);
    }
    return await dispatchControlVerb(store, { ...ctx, permitToken, preAuth }, parsed);
  } finally {
    if (storeOpen) store.close();
  }
}

async function dispatchVerbRoute(env: VerbRouteEnv, verb: CliCommandSpec["verb"]): Promise<VerbResult> {
  const { deps, input, ctx, parsed, auth, effectiveTty, remoteArchive } = env;
  if (verb === "query" || verb === "inspect") return runQueryInspectVerb(env, verb, parsed.positional[0] ?? "");
  if (parsed.verb === "status" && (parsed.options.caps || parsed.options.attention)) {
    const scope = narrowScopeKey(auth.scope_key, parsed.options.scope_key);
    return runCapsSyncCycle({ deps, input, auth, scopeKey: scope, opts: parsed.options, effectiveTty });
  }
  return dispatchControlVerb(deps.store, ctx, parsed, remoteArchive);
}

function buildTransportContext(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  parsed: ParsedCommand,
): { readonly ctx: SurfaceContext; readonly auth: AuthenticatedPermit; readonly effectiveTty: boolean } {
  const authToken = resolveTransportAuthTokenCore(deps.mode === "remote", input.authHeader, parsed.options.permit, deps.permitToken);
  const auth = authenticatePermit(deps.store, { bearerToken: authToken, hostUid: deps.trustedUid }, nowMs());
  assertEnvMatch(deps.store, parsed.options.env);
  const headers = input.headers ?? {};
  const clientTty = headers[TRANSPORT_HEADERS.TTY] !== undefined ? headers[TRANSPORT_HEADERS.TTY] === "1" : deps.isTty;
  const effectiveTty = resolveEffectiveTty(
    clientTty && parsed.options.no_color !== true,
    auth.principal,
    deps.mode === "remote" ? {} : readEnvMap(),
  );
  return {
    ctx: {
      workspaceDir: deps.workspaceDir,
      stateDir: deps.stateDir,
      storePath: deps.store.dbPath,
      isTty: effectiveTty,
      endpoint: deps.endpoint,
      permitToken: authToken,
      hostUid: deps.trustedUid,
      preAuth: auth,
      mode: deps.mode,
      traceId: input.traceId,
      onWatchTick: deps.onWatchTick,
      supervisor: deps.supervisor,
      mirror: deps.mirror,
    },
    auth,
    effectiveTty,
  };
}

function withSharedOptions<C extends ParsedCommand>(cmd: C, patch: Partial<SharedCommandOptions>): C {
  return { ...cmd, options: { ...cmd.options, ...patch } };
}

function resolveIfState(input: TransportInvocationInput): string | undefined {
  if (input.sync.ifState !== undefined) return input.sync.ifState;
  const arg = input.args["if_state"];
  return typeof arg === "string" && arg.length > 0 ? arg : undefined;
}

async function runPostEmitOutcome(args: {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly parsed: ParsedCommand;
  readonly auth: AuthenticatedPermit;
  readonly effectiveTty: boolean;
  readonly preFlight: Extract<EmitPreFlightResult, { readonly ok: true }>;
  readonly result: VerbResult;
}): Promise<CommandRunOutcome> {
  const { deps, input, parsed, auth, effectiveTty, preFlight, result } = args;
  try {
    const post = await runPostEmitSyncFrame({
      deps,
      input,
      scopeMeta: preFlight.scopeMeta,
      principal: auth.principal,
      scopeKey: preFlight.scopeKey,
      effectiveTty,
    });
    if (input.sync.format === "json") {
      const tok = post.syncFrame?.token;
      return {
        kind: "ok",
        result: { ...result, data: tok !== null && tok !== undefined ? { ...result.data, sync_token: tok } : result.data },
        opts: parsed.options,
        effectiveTty,
      };
    }
    return { kind: "ok", result: { ...result, syncFrame: post.syncFrame, entities: post.entities }, opts: parsed.options, effectiveTty };
  } catch (err) {
    writeStderrJsonLog("post_emit_sync_error", {
      code: err instanceof CapcliDomainError ? err.diagnostic.code : DiagCode.E_IO_UPSTREAM,
      error: err instanceof Error ? err.message : String(err),
    });
    return { kind: "ok", result: { ...result, data: { ...result.data, post_sync_omitted: true } }, opts: parsed.options, effectiveTty };
  }
}

async function runControlVerb(args: VerbRouteEnv): Promise<CommandRunOutcome> {
  const { deps, input, ctx, parsed, auth, effectiveTty, remoteArchive } = args;
  const scopeKey = narrowScopeKey(auth.scope_key, parsed.options.scope_key);
  const ifState = resolveIfState(input);
  const effectiveInput: TransportInvocationInput = ifState === undefined ? input : { ...input, sync: { ...input.sync, ifState } };
  const preFlight =
    parsed.verb === "emit" && ifState !== undefined ? await checkEmitPreFlight(deps, effectiveInput, auth.principal, scopeKey) : undefined;
  if (preFlight !== undefined && !preFlight.ok) {
    return {
      kind: "conflict",
      result: buildDivergenceConflict(preFlight.code, preFlight.message, preFlight.divergenceText, preFlight.nextToken, input.traceId),
    };
  }
  const effectiveParsed = preFlight === undefined ? parsed : withSharedOptions(parsed, { scope_key: preFlight.scopeKey });
  const effectiveCtx = preFlight?.viewFence !== undefined ? { ...ctx, viewFence: preFlight.viewFence } : ctx;
  const result = await dispatchControlVerb(deps.store, effectiveCtx, effectiveParsed, remoteArchive);
  if (parsed.verb === "emit" && parsed.options.wait && preFlight !== undefined && result.ok) {
    return runPostEmitOutcome({ deps, input: effectiveInput, parsed, auth, effectiveTty, preFlight, result });
  }
  return { kind: "ok", result, opts: parsed.options, effectiveTty };
}

export async function executeTransportCommand(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  authRef: { permitId?: string | undefined },
  remoteArchive?: SourceArchive,
): Promise<CommandRunOutcome> {
  const cmdSpec = resolveTransportCommandSpecCore(input.command);
  const { parsed: parsedBase, sync } = parseTransportInvocationCore(cmdSpec.verb, input);
  const effectiveInput: TransportInvocationInput = { ...input, sync };
  if (deps.mode === "remote") {
    const earlyToken = resolveTransportAuthTokenCore(true, effectiveInput.authHeader, parsedBase.options.permit, deps.permitToken);
    authenticatePermit(deps.store, { bearerToken: earlyToken, hostUid: deps.trustedUid }, nowMs());
  }
  const session = resolveSessionId(parsedBase.options.session, deps.mode === "remote" ? {} : readEnvMap());
  const parsed = session !== parsedBase.options.session ? withSharedOptions(parsedBase, { session }) : parsedBase;
  if (parsed.options.help) return okTransportOutcomeCore(buildPagedHelpResult(cmdSpec.verb, sync), parsed, false);
  assertSyncFlagsAllowedCore(cmdSpec.verb, effectiveInput.args, effectiveInput.sync);
  const { ctx, auth, effectiveTty } = buildTransportContext(deps, effectiveInput, parsed);
  authRef.permitId = auth.id;
  try {
    return await runDispatchedVerb({ deps, input: effectiveInput, cmdSpec, parsed, ctx, auth, effectiveTty, remoteArchive });
  } catch (err) {
    if (err instanceof CapcliDomainError && DENIAL_CODES.includes(err.diagnostic.code)) {
      const thrash = recordDenialForFailure(deps, auth.id, err.diagnostic.code, effectiveInput, effectiveInput.traceId);
      if (thrash !== undefined) return { kind: "conflict", result: thrash };
    }
    throw err;
  }
}

interface DispatchedVerbInput extends VerbRouteEnv {
  readonly cmdSpec: CliCommandSpec;
}

async function runDispatchedVerb(dispatch: DispatchedVerbInput): Promise<CommandRunOutcome> {
  const { deps, input, cmdSpec, parsed, ctx, auth, effectiveTty, remoteArchive } = dispatch;
  const syncInput =
    !effectiveTty && input.headers?.[TRANSPORT_HEADERS.EXPLICIT_FORMAT] !== "1" && input.sync.format === undefined
      ? { ...input, sync: { ...input.sync, format: "compact" as const } }
      : input;
  if (cmdSpec.verb === "emit") return runControlVerb({ deps, input: syncInput, ctx, parsed, auth, effectiveTty, remoteArchive });
  const result = await dispatchVerbRoute({ deps, input: syncInput, ctx, parsed, auth, effectiveTty, remoteArchive }, cmdSpec.verb);
  return okTransportOutcomeCore(result, parsed, effectiveTty);
}
