import { assertEnvMatch, authenticatePermit, authorizeRight, narrowScopeKey } from "@capcli/engine";
import { recordDenialAndCheckThrash } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  CapcliDomainError,
  type CapcliTransportVerb,
  type CliCommandSpec,
  TRANSPORT_HEADERS,
  type SourceArchive,
  UnimplementedError,
  AWAITING_APPROVAL_STATUS,
  type DiagnosticCode,
  buildHelpText,
  createCapcliError,
  resolveCommandSpec,
  stripBearerPrefix,
} from "@capcli/protocol";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
import { checkEmitPreFlight, runCapsSyncCycle, runPostEmitSyncFrame, runQueryCycle, runTurnsSyncCycle } from "./dyffr-sync.wire";
import type { CapcliTransportDeps } from "./dyffr.types";
import { buildDivergenceConflictCore } from "./error-map.core";
import { runInspectTargetProjection } from "./registry-projection.wire";
import { extractErrorInfoAdapter, nowMsCliAdapter, readEnvMapAdapter, writeStderrJsonLogAdapter } from "./runtime.adapter";
import { classifyErrorInstanceCore, mapTransportFailureCore } from "./error-map.core";
import { assertSyncFlagsAllowedCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./surface-policy.core";
import { runVerifyVerb } from "./surface-verify.wire";
import type { ParsedCommand, SurfaceContext, VerbResult } from "./surface.types";
import { dispatchControlVerb } from "./verbs.wire";

type CommandRunOutcome =
  | { readonly kind: "ok"; readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }
  | { readonly kind: "conflict"; readonly result: TransportInvocationResult };

const MAX_CONCURRENT_VERIFY = 2;
const verifyCounters = new WeakMap<object, { readonly active: number }>();

function acquireVerifySlot(store: object): () => void {
  for (;;) {
    const cur = verifyCounters.get(store) ?? { active: 0 };
    if (cur.active >= MAX_CONCURRENT_VERIFY) {
      throw createCapcliError("E_IO_RATE_LIMIT", "verify concurrency limit reached; retry shortly", "engine");
    }
    verifyCounters.set(store, { active: cur.active + 1 });
    return () => {
      const now = verifyCounters.get(store);
      if (now !== undefined && now.active > 0) verifyCounters.set(store, { active: now.active - 1 });
    };
  }
}

function resolveTransportCommandSpec(input: TransportInvocationInput): CliCommandSpec {
  const cmdSpec = resolveCommandSpec(input.command);
  if (cmdSpec === undefined || (cmdSpec.kind !== "query" && cmdSpec.kind !== "mutate")) {
    throw new UnimplementedError(`transport.command(${input.command})`);
  }
  return cmdSpec;
}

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

function assertPendingAppliesRootScope(auth: AuthenticatedPermit): void {
  if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "pending_applies requires root scope");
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
  if (targetArg.length === 0) throw createCapcliError("E_NEEDS_INPUT", `${verb} requires a target`);
  const readScope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
  if (verb === "query") {
    if (targetArg === AWAITING_APPROVAL_STATUS || targetArg === "pending_applies") assertPendingAppliesRootScope(auth);
    if (!authorizeRight(auth.rights, `view:${targetArg}`)) throw createCapcliError("E_PERMISSION_DENIED", `missing right view:${targetArg}`);
    return runQueryCycle(deps, input, verb, targetArg, {}, auth.principal, readScope, effectiveTty);
  }
  const dispatched = runInspectTargetProjection(deps.store, auth, targetArg, parsed.options, input.sync);
  if (dispatched.kind === "result") return dispatched.result;
  if (dispatched.kind === "sync_entities")
    return runTurnsSyncCycle(deps, input, { ...dispatched, principal: auth.principal, scopeKey: readScope, effectiveTty });
  if (dispatched.viewId === "pending_applies") assertPendingAppliesRootScope(auth);
  return runQueryCycle(deps, input, verb, dispatched.viewId, dispatched.params, auth.principal, readScope, effectiveTty);
}

async function runControlVerb(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  ctx: SurfaceContext,
  parsed: ParsedCommand,
  auth: AuthenticatedPermit,
  effectiveTty: boolean,
): Promise<CommandRunOutcome> {
  const scopeKey = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
  const preFlight =
    parsed.verb === "emit" && input.sync.ifState !== undefined
      ? await checkEmitPreFlight(deps, input, auth.principal, scopeKey)
      : undefined;
  if (preFlight !== undefined && !preFlight.ok) {
    return {
      kind: "conflict",
      result: buildDivergenceConflictCore(preFlight.code, preFlight.message, preFlight.divergenceText, preFlight.nextToken, input.traceId),
    };
  }
  const effectiveParsed = preFlight === undefined ? parsed : { ...parsed, options: { ...parsed.options, scopeKey: preFlight.scopeKey } };
  const effectiveCtx = preFlight?.viewFence !== undefined ? { ...ctx, viewFence: preFlight.viewFence } : ctx;
  const result = await dispatchControlVerb(deps.store, effectiveCtx, effectiveParsed);
  if (parsed.verb === "emit" && parsed.options.wait && preFlight !== undefined) {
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
  return { kind: "ok", result, opts: parsed.options, effectiveTty };
}

const DENIAL_CODES: readonly DiagnosticCode[] = ["E_PERMISSION_DENIED", "E_SCOPE_DENIED", "E_TAINT_REJECTED"];

function recordDenialForFailure(
  deps: CapcliTransportDeps,
  permitId: string,
  code: DiagnosticCode,
  input: TransportInvocationInput,
  traceId: string,
): TransportInvocationResult | undefined {
  if (!DENIAL_CODES.includes(code)) return undefined;
  const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
  const thrash = recordDenialAndCheckThrash(deps.store, permitId, target, code, nowMsCliAdapter());
  if (!thrash.blocked) return undefined;
  const cooldown = createCapcliError("E_THRASH_COOLDOWN", `permit ${permitId} paused after repeated denials`, "caller");
  const info = extractErrorInfoAdapter(cooldown);
  return mapTransportFailureCore(classifyErrorInstanceCore(info.err, info.message, info.isViewSig), traceId);
}

export async function executeTransportCommand(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  authRef: { permitId?: string | undefined },
  remoteArchive?: SourceArchive,
): Promise<CommandRunOutcome> {
  const cmdSpec = resolveTransportCommandSpec(input);
  const parsedBase = buildParsedCommandFromTransportCore(cmdSpec.verb, input);
  const session = resolveSessionIdCore(parsedBase.options.session, deps.remoteMode ? {} : readEnvMapAdapter());
  const parsed = session !== parsedBase.options.session ? { ...parsedBase, options: { ...parsedBase.options, session } } : parsedBase;
  if (parsed.options.help) {
    const helpText = buildHelpText(cmdSpec.verb);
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
    // Denial recording + thrash check live here (not in transport error serialization).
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
    !effectiveTty && (input.headers ?? {})[TRANSPORT_HEADERS.EXPLICIT_FORMAT] !== "1" && input.sync.format === undefined
      ? { ...input, sync: { ...input.sync, format: "compact" as const } }
      : input;
  if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
    return {
      kind: "ok",
      result: await runQueryInspectVerb(deps, syncInput, cmdSpec.verb, parsed, auth, parsed.positional[0] ?? "", effectiveTty),
      opts: parsed.options,
      effectiveTty,
    };
  }
  if (cmdSpec.verb === "status" && (parsed.options.caps || parsed.options.attention)) {
    return {
      kind: "ok",
      result: await runCapsSyncCycle(
        deps,
        syncInput,
        auth,
        narrowScopeKey(auth.scope_key, parsed.options.scopeKey),
        parsed.options,
        effectiveTty,
      ),
      opts: parsed.options,
      effectiveTty,
    };
  }
  if (cmdSpec.verb === "verify") {
    const release = acquireVerifySlot(deps.store);
    const sliceCell =
      parsed.options.sliceCell ??
      (parsed.positional[0] !== undefined && parsed.positional[0].length > 0 ? parsed.positional[0] : undefined);
    try {
      return {
        kind: "ok",
        result: await runVerifyVerb(deps.store, ctx, { ...parsed.options, sliceCell }, remoteArchive),
        opts: parsed.options,
        effectiveTty,
      };
    } finally {
      release();
    }
  }
  return runControlVerb(deps, syncInput, ctx, parsed, auth, effectiveTty);
}
