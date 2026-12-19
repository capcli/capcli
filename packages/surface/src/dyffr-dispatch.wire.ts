import { assertEnvMatch, authenticatePermit, authorizeRight, narrowScopeKey } from "@capcli/engine";
import {
  type AuthenticatedPermit,
  type CapcliTransportVerb,
  type CliCommandSpec,
  type SourceArchive,
  UnimplementedError,
  createCapcliError,
  resolveCommandSpec,
  stripBearerPrefix,
} from "@capcli/protocol";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
import { checkEmitPreFlight, runCapsSyncCycle, runPostEmitSyncFrame, runQueryCycle, runTurnsSyncCycle } from "./dyffr-sync.wire";
import { buildDivergenceConflictCore } from "./dyffr.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import { runInspectTargetProjection } from "./registry-projection.wire";
import { readEnvMapAdapter } from "./runtime.adapter";
import { assertSyncFlagsAllowedCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./surface-policy.core";
import { runVerifyVerb } from "./surface-verify.wire";
import type { ParsedCommand, SurfaceContext, VerbResult } from "./surface.types";
import { dispatchControlVerb } from "./verbs.wire";

type CommandRunOutcome =
  | { readonly kind: "ok"; readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }
  | { readonly kind: "conflict"; readonly result: TransportInvocationResult };

const MAX_CONCURRENT_VERIFY = 2;
let activeVerifies = 0;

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
  const auth = authenticatePermit(deps.store, { bearerToken: authToken, peerUid: deps.peerUid, hostUid: deps.hostUid });
  const clientTty = input.headers?.["x-capcli-tty"] !== undefined ? input.headers["x-capcli-tty"] === "1" : deps.isTty;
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
      peerUid: deps.peerUid,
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
    if (targetArg === "pending_applies" && auth.scope_key !== "*")
      throw createCapcliError("E_SCOPE_DENIED", "pending_applies requires root scope");
    if (!authorizeRight(auth.rights, `view:${targetArg}`))
      throw createCapcliError("E_PERMISSION_DENIED", `missing right view:${targetArg}`);
    return runQueryCycle(deps, input, verb, targetArg, {}, auth.principal, readScope, effectiveTty);
  }
  const dispatched = runInspectTargetProjection(deps.store, auth, targetArg, parsed.options, input.sync);
  if (dispatched.kind === "result") return dispatched.result;
  if (dispatched.kind === "sync_entities")
    return runTurnsSyncCycle(deps, input, { ...dispatched, principal: auth.principal, scopeKey: readScope, effectiveTty });
  if (dispatched.viewId === "pending_applies" && auth.scope_key !== "*")
    throw createCapcliError("E_SCOPE_DENIED", "pending_applies requires root scope");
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
    } catch {
      return { kind: "ok", result: { ...result, data: { ...result.data, post_sync_omitted: true } }, opts: parsed.options, effectiveTty };
    }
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
  const session = resolveSessionIdCore(parsedBase.options.session, deps.remoteMode ? {} : readEnvMapAdapter());
  const parsed = session !== parsedBase.options.session ? { ...parsedBase, options: { ...parsedBase.options, session } } : parsedBase;
  if (parsed.options.help) {
    return {
      kind: "ok",
      result: { verb: cmdSpec.verb, stateModified: false, data: { verb: cmdSpec.verb, help: true }, nextCommand: `capcli ${cmdSpec.verb}` },
      opts: parsed.options,
      effectiveTty: false,
    };
  }
  assertSyncFlagsAllowedCore(cmdSpec.verb, input.args, input.sync);
  const { ctx, auth, effectiveTty } = buildTransportContext(deps, input, parsed);
  authRef.permitId = auth.id;
  const syncInput =
    !effectiveTty && input.headers?.["x-capcli-explicit-format"] !== "1" && input.sync.format === undefined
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
    if (activeVerifies >= MAX_CONCURRENT_VERIFY) {
      throw createCapcliError("E_IO_RATE_LIMIT", "verify concurrency limit reached; retry shortly", "engine");
    }
    activeVerifies += 1;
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
      activeVerifies -= 1;
    }
  }
  return runControlVerb(deps, syncInput, ctx, parsed, auth, effectiveTty);
}
