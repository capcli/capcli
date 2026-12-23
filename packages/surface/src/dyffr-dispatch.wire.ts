import { assertEnvMatch, authenticatePermit, narrowScopeKey } from "@capcli/engine";
import type { VerbResult } from "@capcli/protocol";
import {
  type AuthenticatedPermit,
  CapcliDomainError,
  type CliCommandSpec,
  DiagCode,
  type SourceArchive,
  TRANSPORT_HEADERS,
} from "@capcli/protocol";
import { readEnvMap, writeStderrJsonLog } from "@capcli/runtime";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { DENIAL_CODES, recordDenialForFailure } from "./denial.wire.js";
import { checkEmitPreFlight, runPostEmitSyncFrame } from "./dyffr-emit-sync.wire.js";
import { assertTransportArgShapeCore, buildParsedCommandFromTransport } from "./dyffr-options.core.js";
import type { CapcliTransportDeps, CommandRunOutcome } from "./dyffr.types.js";
import { buildPagedHelpResultCore } from "./help-page.core.js";
import { extractErrorInfo } from "./runtime.adapter.js";
import { resolveEffectiveTty, resolveSessionId } from "./session-policy.core.js";
import {
  assertSyncFlagsAllowedCore,
  okTransportOutcomeCore,
  resolveTransportAuthTokenCore,
  resolveTransportCommandSpecCore,
} from "./surface-policy.core.js";
import type { ParsedCommand, SurfaceContext } from "./surface.types.js";
import { buildDivergenceConflict } from "./transport-error.core.js";
import { dispatchControlVerb, dispatchVerbRoute } from "./verbs.wire.js";

function buildTransportContext(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  parsed: ParsedCommand,
): { readonly ctx: SurfaceContext; readonly auth: AuthenticatedPermit; readonly effectiveTty: boolean } {
  const authToken = resolveTransportAuthTokenCore(deps.remoteMode, input.authHeader, parsed.options.permit, deps.permitToken);
  const auth = authenticatePermit(deps.store, { bearerToken: authToken, hostUid: deps.hostUid });
  assertEnvMatch(deps.store, parsed.options.env);
  const headers = input.headers ?? {};
  const clientTty = headers[TRANSPORT_HEADERS.TTY] !== undefined ? headers[TRANSPORT_HEADERS.TTY] === "1" : deps.isTty;
  const effectiveTty = resolveEffectiveTty(
    clientTty && parsed.options.noColor !== true,
    auth.principal,
    deps.remoteMode ? {} : readEnvMap(),
  );
  return {
    ctx: {
      workspaceDir: deps.workspaceDir,
      stateDir: deps.stateDir,
      storePath: deps.store.dbPath,
      isTty: effectiveTty,
      endpoint: deps.endpoint,
      permitToken: authToken,
      hostUid: deps.hostUid,
      preAuth: auth,
      remoteMode: deps.remoteMode,
      traceId: input.traceId,
      onWatchTick: deps.onWatchTick,
    },
    auth,
    effectiveTty,
  };
}

type EmitPreFlight = Extract<Awaited<ReturnType<typeof checkEmitPreFlight>>, { readonly ok: true }>;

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
  readonly preFlight: EmitPreFlight;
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
    const info = extractErrorInfo(err instanceof Error ? err : new Error(String(err)));
    writeStderrJsonLog("post_emit_sync_error", {
      code: info.err instanceof CapcliDomainError ? info.err.diagnostic.code : DiagCode.E_IO_UPSTREAM,
      error: info.message,
    });
    return { kind: "ok", result: { ...result, data: { ...result.data, post_sync_omitted: true } }, opts: parsed.options, effectiveTty };
  }
}

async function runControlVerb(args: {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly ctx: SurfaceContext;
  readonly parsed: ParsedCommand;
  readonly auth: AuthenticatedPermit;
  readonly effectiveTty: boolean;
  readonly remoteArchive?: SourceArchive | undefined;
}): Promise<CommandRunOutcome> {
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
  const effectiveParsed = preFlight === undefined ? parsed : { ...parsed, options: { ...parsed.options, scopeKey: preFlight.scopeKey } };
  const effectiveCtx = preFlight?.viewFence !== undefined ? { ...ctx, viewFence: preFlight.viewFence } : ctx;
  const result = await dispatchControlVerb(deps.store, effectiveCtx, effectiveParsed, remoteArchive);
  if (parsed.verb === "emit" && parsed.options.wait && preFlight !== undefined && result.failure === undefined) {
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
  const parsedBase = buildParsedCommandFromTransport(cmdSpec.verb, input);
  const sync = assertTransportArgShapeCore(cmdSpec.verb, input, parsedBase);
  const effectiveInput: TransportInvocationInput = { ...input, sync };
  if (deps.remoteMode === true) {
    const earlyToken = resolveTransportAuthTokenCore(true, effectiveInput.authHeader, parsedBase.options.permit, deps.permitToken);
    authenticatePermit(deps.store, { bearerToken: earlyToken, hostUid: deps.hostUid });
  }
  const session = resolveSessionId(parsedBase.options.session, deps.remoteMode ? {} : readEnvMap());
  const parsed = session !== parsedBase.options.session ? { ...parsedBase, options: { ...parsedBase.options, session } } : parsedBase;
  if (parsed.options.help) return okTransportOutcomeCore(buildPagedHelpResultCore(cmdSpec.verb, sync), parsed, false);
  assertSyncFlagsAllowedCore(cmdSpec.verb, effectiveInput.args, effectiveInput.sync);
  const { ctx, auth, effectiveTty } = buildTransportContext(deps, effectiveInput, parsed);
  authRef.permitId = auth.id;
  try {
    return await runDispatchedVerb({ deps, input: effectiveInput, cmdSpec, parsed, ctx, auth, effectiveTty, remoteArchive });
  } catch (err) {
    const info = extractErrorInfo(err instanceof Error ? err : new Error(String(err)));
    if (info.err instanceof CapcliDomainError && DENIAL_CODES.includes(info.err.diagnostic.code)) {
      const thrash = recordDenialForFailure(deps, auth.id, info.err.diagnostic.code, effectiveInput, effectiveInput.traceId);
      if (thrash !== undefined) return { kind: "conflict", result: thrash };
    }
    throw err;
  }
}

interface DispatchedVerbInput {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly cmdSpec: CliCommandSpec;
  readonly parsed: ParsedCommand;
  readonly ctx: SurfaceContext;
  readonly auth: AuthenticatedPermit;
  readonly effectiveTty: boolean;
  readonly remoteArchive?: SourceArchive | undefined;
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
