import { assertEnvMatch, authenticatePermit, narrowScopeKey } from "@capcli/engine";
import type { AuthenticatedPermit, CliCommandSpec, ParsedCommand, SharedCommandOptions, SourceArchive, VerbResult } from "@capcli/protocol";
import {
  CapcliDomainError,
  DiagCode,
  TRANSPORT_HEADERS,
  buildDivergenceConflict,
  resolveEffectiveTty,
  resolveSessionId,
} from "@capcli/protocol";
import { nowMs, readEnvMap, writeStderrJsonLog } from "@capcli/runtime";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { runCapsSyncCycle } from "./caps-sync.wire.js";
import { DENIAL_CODES, recordDenialForFailure } from "./denial.wire.js";
import { checkEmitPreFlight, runPostEmitSyncFrame } from "./emit-sync.wire.js";
import { buildPagedHelpResult } from "./help-page.core.js";
import {
  assertSyncFlagsAllowedCore,
  okTransportOutcomeCore,
  resolveTransportAuthTokenCore,
  resolveTransportCommandSpecCore,
} from "./surface-policy.core.js";
import type { SurfaceContext } from "./surface.types.js";
import { parseTransportInvocationCore } from "./transport-options.core.js";
import type { CapcliTransportDeps, CommandRunOutcome, EmitPreFlightResult, VerbRouteEnv } from "./transport.types.js";
import { dispatchControlVerb, runQueryInspectVerb } from "./verb-dispatch.wire.js";

async function dispatchVerbRoute(env: VerbRouteEnv, verb: CliCommandSpec["verb"]): Promise<VerbResult> {
  const { deps, input, ctx, parsed, auth, effectiveTty, remoteArchive } = env;
  if (verb === "query" || verb === "inspect") return runQueryInspectVerb(env, verb, parsed.positional[0] ?? "");
  if (parsed.verb === "status" && (parsed.options.caps || parsed.options.attention)) {
    const scope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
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
    clientTty && parsed.options.noColor !== true,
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
  const scopeKey = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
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
  const effectiveParsed = preFlight === undefined ? parsed : withSharedOptions(parsed, { scopeKey: preFlight.scopeKey });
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
