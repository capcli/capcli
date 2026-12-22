import { assertEnvMatch, authenticatePermit, authorizeRight, narrowScopeKey, readActiveRegistryJson } from "@capcli/engine";
import {
  type AuthenticatedPermit,
  CapcliDomainError,
  type CapcliTransportVerb,
  type CliCommandSpec,
  type SourceArchive,
  TRANSPORT_HEADERS,
  createCapcliError,
  resolveCommandSpec,
  stripBearerPrefix,
} from "@capcli/protocol";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { DENIAL_CODES, recordDenialForFailure } from "./denial.wire.js";
import { checkEmitPreFlight, runPostEmitSyncFrame } from "./dyffr-emit-sync.wire.js";
import { assertTransportArgShapeCore, buildParsedCommandFromTransportCore } from "./dyffr-options.core.js";
import { runCapsSyncCycle, runQueryCycle } from "./dyffr-sync.wire.js";
import type { CapcliTransportDeps } from "./dyffr.types.js";
import { buildDivergenceConflictCore } from "./error-map.core.js";
import { buildCliHelpTextCore } from "./help.core.js";
import { runInspectTargetProjection } from "./inspect-dispatch.wire.js";
import { extractErrorInfoAdapter, readEnvMapAdapter, writeStderrJsonLogAdapter } from "./runtime.adapter.js";
import { assertSyncFlagsAllowedCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./surface-policy.core.js";
import type { ParsedCommand, SurfaceContext, VerbResult } from "./surface.types.js";
import { dispatchControlVerb } from "./verbs.wire.js";

type CommandRunOutcome =
  | { readonly kind: "ok"; readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }
  | { readonly kind: "conflict"; readonly result: TransportInvocationResult };

function resolveTransportCommandSpec(input: TransportInvocationInput): CliCommandSpec {
  const cmdSpec = resolveCommandSpec(input.command);
  if (cmdSpec === undefined || (cmdSpec.kind !== "query" && cmdSpec.kind !== "mutate"))
    throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported transport command ${input.command}`);
  return cmdSpec;
}

const okOutcome = (result: VerbResult, parsed: ParsedCommand, effectiveTty: boolean): CommandRunOutcome => ({
  kind: "ok",
  result,
  opts: parsed.options,
  effectiveTty,
});

function buildTransportContext(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  parsed: ParsedCommand,
): { readonly ctx: SurfaceContext; readonly auth: AuthenticatedPermit; readonly effectiveTty: boolean } {
  assertEnvMatch(deps.store, parsed.options.env);
  const authToken = stripBearerPrefix(input.authHeader) ?? parsed.options.permit ?? deps.permitToken;
  const auth = authenticatePermit(deps.store, { bearerToken: authToken, hostUid: deps.hostUid });
  const headers = input.headers ?? {};
  const clientTty = headers[TRANSPORT_HEADERS.TTY] !== undefined ? headers[TRANSPORT_HEADERS.TTY] === "1" : deps.isTty;
  const effectiveTty = resolveEffectiveTtyCore(
    clientTty && parsed.options.noColor !== true,
    auth.principal,
    deps.remoteMode ? {} : readEnvMapAdapter(),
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

function assertRootOnlyViewScope(deps: CapcliTransportDeps, viewId: string, auth: AuthenticatedPermit): void {
  const entry = auth.scope_key === "*" ? undefined : readActiveRegistryJson(deps.store)?.views[viewId];
  const rootOnly = viewId === "pending_applies" || Object.getOwnPropertyDescriptor(entry ?? {}, "root_only")?.value === true;
  if (auth.scope_key !== "*" && rootOnly) throw createCapcliError("E_SCOPE_DENIED", `view ${viewId} is root-only and requires root scope`);
}

async function runQueryInspectVerb(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  verb: Extract<CapcliTransportVerb, "query" | "inspect">,
  parsed: ParsedCommand,
  auth: AuthenticatedPermit,
  targetArg: string,
  effectiveTty: boolean,
): Promise<VerbResult> {
  if (targetArg.length === 0)
    throw createCapcliError(
      "E_NEEDS_INPUT",
      `missing <target>; usage: capcli ${verb} <target>`,
      "caller",
      undefined,
      undefined,
      `capcli ${verb} <target>`,
    );
  const readScope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
  if (verb === "query") {
    assertRootOnlyViewScope(deps, targetArg, auth);
    if (!authorizeRight(auth.rights, `view:${targetArg}`))
      throw createCapcliError("E_PERMISSION_DENIED", `missing right view:${targetArg}`);
    return runQueryCycle(deps, input, verb, targetArg, {}, auth.principal, readScope, effectiveTty);
  }
  const dispatched = runInspectTargetProjection(deps.store, auth, targetArg, parsed.options, input.sync);
  if (dispatched.kind === "result") return dispatched.result;
  assertRootOnlyViewScope(deps, dispatched.viewId, auth);
  return runQueryCycle(deps, input, verb, dispatched.viewId, dispatched.params, auth.principal, readScope, effectiveTty, dispatched.limit);
}

type EmitPreFlight = Extract<Awaited<ReturnType<typeof checkEmitPreFlight>>, { readonly ok: true }>;

function resolveIfState(input: TransportInvocationInput): string | undefined {
  if (input.sync.ifState !== undefined) return input.sync.ifState;
  const arg = input.args["if_state"];
  return typeof arg === "string" && arg.length > 0 ? arg : undefined;
}

async function runPostEmitOutcome(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  parsed: ParsedCommand,
  auth: AuthenticatedPermit,
  effectiveTty: boolean,
  preFlight: EmitPreFlight,
  result: VerbResult,
): Promise<CommandRunOutcome> {
  try {
    const post = await runPostEmitSyncFrame(deps, input, preFlight.scopeMeta, auth.principal, preFlight.scopeKey, effectiveTty);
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
    const info = extractErrorInfoAdapter(err instanceof Error ? err : new Error(String(err)));
    writeStderrJsonLogAdapter("post_emit_sync_error", {
      code: info.err instanceof CapcliDomainError ? info.err.diagnostic.code : "E_IO_UPSTREAM",
      error: info.message,
    });
    return { kind: "ok", result: { ...result, data: { ...result.data, post_sync_omitted: true } }, opts: parsed.options, effectiveTty };
  }
}

async function runControlVerb(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  ctx: SurfaceContext,
  parsed: ParsedCommand,
  auth: AuthenticatedPermit,
  effectiveTty: boolean,
  remoteArchive?: SourceArchive,
): Promise<CommandRunOutcome> {
  const scopeKey = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
  const ifState = resolveIfState(input);
  const effectiveInput: TransportInvocationInput = ifState === undefined ? input : { ...input, sync: { ...input.sync, ifState } };
  const preFlight =
    parsed.verb === "emit" && ifState !== undefined ? await checkEmitPreFlight(deps, effectiveInput, auth.principal, scopeKey) : undefined;
  if (preFlight !== undefined && !preFlight.ok) {
    return {
      kind: "conflict",
      result: buildDivergenceConflictCore(preFlight.code, preFlight.message, preFlight.divergenceText, preFlight.nextToken, input.traceId),
    };
  }
  const effectiveParsed = preFlight === undefined ? parsed : { ...parsed, options: { ...parsed.options, scopeKey: preFlight.scopeKey } };
  const effectiveCtx = preFlight?.viewFence !== undefined ? { ...ctx, viewFence: preFlight.viewFence } : ctx;
  const result = await dispatchControlVerb(deps.store, effectiveCtx, effectiveParsed, remoteArchive);
  if (parsed.verb === "emit" && parsed.options.wait && preFlight !== undefined && result.failure === undefined) {
    return runPostEmitOutcome(deps, effectiveInput, parsed, auth, effectiveTty, preFlight, result);
  }
  return { kind: "ok", result, opts: parsed.options, effectiveTty };
}

export async function executeTransportCommand(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  authRef: { permitId?: string | undefined },
  remoteArchive?: SourceArchive,
): Promise<CommandRunOutcome> {
  const cmdSpec = resolveTransportCommandSpec(input);
  const parsedBase = buildParsedCommandFromTransportCore(cmdSpec.verb, input);
  assertTransportArgShapeCore(cmdSpec.verb, input, parsedBase);
  const session = resolveSessionIdCore(parsedBase.options.session, deps.remoteMode ? {} : readEnvMapAdapter());
  const parsed = session !== parsedBase.options.session ? { ...parsedBase, options: { ...parsedBase.options, session } } : parsedBase;
  if (parsed.options.help) {
    const helpText = buildCliHelpTextCore(cmdSpec.verb);
    return {
      kind: "ok",
      result: {
        verb: cmdSpec.verb,
        stateModified: false,
        data: { verb: cmdSpec.verb },
        syncFrame: { kind: "snapshot", token: null, text: helpText, json: JSON.stringify({ verb: cmdSpec.verb, help: helpText }) },
        nextCommand: `capcli ${cmdSpec.verb}`,
      },
      opts: parsed.options,
      effectiveTty: false,
    };
  }
  assertSyncFlagsAllowedCore(cmdSpec.verb, input.args, input.sync);
  const { ctx, auth, effectiveTty } = buildTransportContext(deps, input, parsed);
  authRef.permitId = auth.id;
  try {
    return await runDispatchedVerb(deps, input, cmdSpec, parsed, ctx, auth, effectiveTty, remoteArchive);
  } catch (err) {
    const info = extractErrorInfoAdapter(err instanceof Error ? err : new Error(String(err)));
    if (info.err instanceof CapcliDomainError && DENIAL_CODES.includes(info.err.diagnostic.code)) {
      const thrash = recordDenialForFailure(deps, auth.id, info.err.diagnostic.code, input, input.traceId);
      if (thrash !== undefined) return { kind: "conflict", result: thrash };
    }
    throw err;
  }
}

async function runDispatchedVerb(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  cmdSpec: CliCommandSpec,
  parsed: ParsedCommand,
  ctx: SurfaceContext,
  auth: AuthenticatedPermit,
  effectiveTty: boolean,
  remoteArchive?: SourceArchive,
): Promise<CommandRunOutcome> {
  const syncInput =
    !effectiveTty && input.headers?.[TRANSPORT_HEADERS.EXPLICIT_FORMAT] !== "1" && input.sync.format === undefined
      ? { ...input, sync: { ...input.sync, format: "compact" as const } }
      : input;
  if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
    const result = await runQueryInspectVerb(deps, syncInput, cmdSpec.verb, parsed, auth, parsed.positional[0] ?? "", effectiveTty);
    return okOutcome(result, parsed, effectiveTty);
  }
  if (cmdSpec.verb === "status" && (parsed.options.caps || parsed.options.attention)) {
    const scope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
    const result = await runCapsSyncCycle(deps, syncInput, auth, scope, parsed.options, effectiveTty);
    return okOutcome(result, parsed, effectiveTty);
  }
  return runControlVerb(deps, syncInput, ctx, parsed, auth, effectiveTty, remoteArchive);
}
