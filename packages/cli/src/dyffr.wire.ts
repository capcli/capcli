import { assertEnvMatch, authenticatePermit, authorizeRight, narrowScopeKey } from "@capcli/engine";
import { recordDenialAndCheckThrash } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  CLI_COMMAND_SPECS,
  CapcliDomainError,
  type CapcliTransportVerb,
  type CliCommandSpec,
  FROZEN_LIMITS,
  type SourceArchive,
  UnimplementedError,
  createCapcliError,
} from "@capcli/protocol";
import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { decodeBase64Core } from "./archive.core";
import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
import { checkEmitPreFlight, runCapsSyncCycle, runPostEmitSyncFrame, runQueryCycle, runTurnsSyncCycle } from "./dyffr-sync.wire";
import {
  TRANSPORT_CAPABILITIES,
  buildDivergenceConflictCore,
  buildSyncDbConfigCore,
  buildTransportOkResultCore,
  classifyErrorInstanceCore,
  mapTransportFailureCore,
} from "./dyffr.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import { assertSyncFlagsAllowedCore, buildTransportCommandsCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./flags.core";
import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
import { writeBinaryFileAdapter, writeTextFileAdapter } from "./fs.adapter";
import { runInspectTargetProjection } from "./registry-projection.wire";
import { extractErrorInfoAdapter, newTraceIdAdapter, nowMsCliAdapter, readEnvMapAdapter, stringWidthAdapter } from "./stdio.adapter";
import { runVerifyVerb } from "./surface-verify.wire";
import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { dispatchControlVerb } from "./verbs.wire";

export function buildTransportDeps(
  store: CapcliTransportDeps["store"],
  ctx: SurfaceContext,
  headers: Readonly<Record<string, string>>,
  isTty: boolean,
  remoteMode = false,
): CapcliTransportDeps {
  return {
    store,
    workspaceDir: ctx.workspaceDir,
    stateDir: ctx.stateDir,
    endpoint: ctx.endpoint,
    permitToken: ctx.permitToken,
    peerUid: ctx.peerUid,
    hostUid: ctx.hostUid,
    headers,
    isTty,
    syncDb: buildSyncDbConfigCore(ctx.stateDir),
    remoteMode,
  };
}

export function createCapcliTransportApp(deps: CapcliTransportDeps): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: buildTransportCommandsCore(),
    invoke: (input) => invokeCapcliTransport(deps, input),
  };
}

function recordDenialThrash(
  deps: CapcliTransportDeps,
  permitId: string | undefined,
  input: TransportInvocationInput,
  error: CapcliDomainError,
): CapcliDomainError {
  const code = error.diagnostic.code;
  if (permitId === undefined) return error;
  if (code !== "E_CONTRACT_VIOLATION" && code !== "E_SCOPE_DENIED" && code !== "E_TAINT_REJECTED") return error;
  const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
  const thrash = recordDenialAndCheckThrash(deps.store, permitId, target, code, nowMsCliAdapter());
  return thrash.blocked ? createCapcliError("E_THRASH_COOLDOWN", `permit ${permitId} paused after repeated denials`, "caller") : error;
}

export async function invokeCapcliTransport(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  remoteArchive?: SourceArchive,
): Promise<TransportInvocationResult> {
  const traceId = input.traceId || newTraceIdAdapter();
  const authRef: { permitId?: string | undefined } = {};
  try {
    const cmd = await runCommand(deps, { ...input, traceId }, authRef, remoteArchive);
    if (cmd.kind === "conflict") return cmd.result;
    const { result, opts, effectiveTty } = cmd;
    const pickSource = result.entities !== undefined ? { ...result.data, items: result.entities } : result.data;
    const picked =
      opts.pick !== undefined ? { ...result, syncFrame: undefined, data: { picked: pickJsonFieldCore(pickSource, opts.pick) } } : result;
    const normalized = opts.quiet && picked.syncFrame !== undefined ? { ...picked, syncFrame: { ...picked.syncFrame, text: "" } } : picked;
    const rendered = renderTransportOutput(normalized, opts, input, effectiveTty, deps.remoteMode === true);
    return buildTransportOkResultCore(normalized, rendered);
  } catch (error) {
    const info = extractErrorInfoAdapter(error);
    const failure = classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.viewSigCode);
    if (info.err instanceof CapcliDomainError) {
      const finalErr = recordDenialThrash(deps, authRef.permitId, input, info.err);
      const finalInfo = extractErrorInfoAdapter(finalErr);
      return mapTransportFailureCore(
        classifyErrorInstanceCore(finalInfo.err, finalInfo.message, finalInfo.isViewSig, finalInfo.viewSigCode),
        traceId,
      );
    }
    return mapTransportFailureCore(failure, traceId);
  }
}

function renderTransportOutput(
  picked: VerbResult,
  opts: VerbCommandOptions,
  input: TransportInvocationInput,
  effectiveTty: boolean,
  remoteMode: boolean,
): string {
  const rendered = opts.quiet || picked.syncFrame !== undefined ? "" : formatControlResultCore(picked, effectiveTty, stringWidthAdapter);
  const outFile = opts.out;
  if (!remoteMode && picked.clientFiles !== undefined) {
    for (const [relPath, b64] of Object.entries(picked.clientFiles)) {
      writeBinaryFileAdapter(relPath, decodeBase64Core(b64));
    }
  }
  if (!remoteMode && outFile !== undefined && outFile.length > 0) {
    writeTextFileAdapter(outFile, JSON.stringify(picked.data));
  } else if (input.sync.format === "json") {
    assertTokenCageCore("json", utf8ByteLenCore(picked.syncFrame?.json ?? JSON.stringify(picked.data)));
  } else if (picked.verb === "status" && picked.syncFrame !== undefined) {
    assertTokenCageCore("caps", utf8ByteLenCore(picked.syncFrame.text));
  } else if (picked.verb === "query" || picked.verb === "inspect") {
    assertTokenCageCore("leaf", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
  }
  return rendered;
}

type CommandRunOutcome =
  | { readonly kind: "ok"; readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }
  | { readonly kind: "conflict"; readonly result: TransportInvocationResult };

async function runCommand(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  authRef: { permitId?: string | undefined },
  remoteArchive?: SourceArchive,
): Promise<CommandRunOutcome> {
  const cmdSpec = resolveTransportCommandSpec(input);
  const parsedBase = buildParsedCommandFromTransportCore(cmdSpec.verb, input);
  const resolvedSession = resolveSessionIdCore(parsedBase.options.session, deps.remoteMode ? {} : readEnvMapAdapter());
  const parsed =
    resolvedSession !== parsedBase.options.session
      ? { ...parsedBase, options: { ...parsedBase.options, session: resolvedSession } }
      : parsedBase;
  if (parsed.options.help) {
    return {
      kind: "ok",
      result: {
        verb: cmdSpec.verb,
        stateModified: false,
        data: { command: cmdSpec.verb, description: cmdSpec.description },
        nextCommand: `capcli ${cmdSpec.verb}`,
      },
      opts: parsed.options,
      effectiveTty: false,
    };
  }
  assertSyncFlagsAllowedCore(cmdSpec.verb, input.args, input.sync);
  const { ctx, auth, effectiveTty } = buildTransportContext(deps, input, parsed);
  authRef.permitId = auth.id;
  const syncInput =
    !effectiveTty && input.headers?.["x-capcli-explicit-format"] !== "1"
      ? { ...input, sync: { ...input.sync, format: "compact" as const } }
      : input;
  if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
    return {
      kind: "ok",
      result: await runQueryInspectVerb(deps, syncInput, cmdSpec.verb, parsed, auth, parsed.positional[0] ?? ""),
      opts: parsed.options,
      effectiveTty,
    };
  }
  if (cmdSpec.verb === "status" && (parsed.options.caps || parsed.options.attention)) {
    return {
      kind: "ok",
      result: await runCapsSyncCycle(deps, syncInput, auth, narrowScopeKey(auth.scope_key, parsed.options.scopeKey), parsed.options),
      opts: parsed.options,
      effectiveTty,
    };
  }
  if (cmdSpec.verb === "verify" && remoteArchive !== undefined) {
    return { kind: "ok", result: await runVerifyVerb(deps.store, ctx, parsed.options, remoteArchive), opts: parsed.options, effectiveTty };
  }
  return runControlVerb(deps, syncInput, ctx, parsed, auth, effectiveTty);
}

function resolveTransportCommandSpec(input: TransportInvocationInput): CliCommandSpec {
  const cmdSpec = CLI_COMMAND_SPECS.find((c) => (c.kind === "query" || c.kind === "mutate") && c.verb === input.command);
  if (cmdSpec === undefined) throw new UnimplementedError(`transport.command(${input.command})`);
  return cmdSpec;
}

function buildTransportContext(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  parsed: ParsedCommand,
): { readonly ctx: SurfaceContext; readonly auth: AuthenticatedPermit; readonly effectiveTty: boolean } {
  assertEnvMatch(deps.store, parsed.options.env);
  const authToken = input.authHeader?.replace(/^Bearer\s+/, "") ?? parsed.options.permit ?? deps.permitToken;
  const auth = authenticatePermit(deps.store, { bearerToken: authToken, peerUid: deps.peerUid, hostUid: deps.hostUid });
  const effectiveTty = resolveEffectiveTtyCore(deps.isTty && parsed.options.noColor !== true, auth.principal, readEnvMapAdapter());
  const ctx: SurfaceContext = {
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
  };
  return { ctx, auth, effectiveTty };
}

async function runQueryInspectVerb(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  verb: Extract<CapcliTransportVerb, "query" | "inspect">,
  parsed: ParsedCommand,
  auth: AuthenticatedPermit,
  targetArg: string,
): Promise<VerbResult> {
  if (targetArg.length === 0) throw createCapcliError("E_NEEDS_INPUT", `${verb} requires a target`);
  const readScope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
  if (verb === "query") {
    if (!authorizeRight(auth.rights, `view:${targetArg}`)) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${targetArg}`);
    }
    return runQueryCycle(deps, input, verb, targetArg, {}, auth.principal, readScope);
  }
  const dispatched = runInspectTargetProjection(deps.store, deps.stateDir, auth, targetArg, parsed.options, input.sync);
  if (dispatched.kind === "result") return dispatched.result;
  if (dispatched.kind === "sync_entities") {
    return runTurnsSyncCycle(deps, input, { ...dispatched, principal: auth.principal, scopeKey: readScope });
  }
  if (!authorizeRight(auth.rights, `view:${dispatched.viewId}`)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${dispatched.viewId}`);
  }
  return runQueryCycle(deps, input, verb, dispatched.viewId, dispatched.params, auth.principal, readScope);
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
  const result = await dispatchControlVerb(deps.store, ctx, effectiveParsed);
  if (parsed.verb === "emit" && parsed.options.wait && preFlight !== undefined) {
    const post = await runPostEmitSyncFrame(deps, input, preFlight.scopeMeta, auth.principal, scopeKey);
    if (input.sync.format === "json") {
      const tok = post.syncFrame?.token;
      const data = tok !== null && tok !== undefined ? { ...result.data, sync_token: tok } : result.data;
      return { kind: "ok", result: { ...result, data }, opts: parsed.options, effectiveTty };
    }
    return { kind: "ok", result: { ...result, syncFrame: post.syncFrame, entities: post.entities }, opts: parsed.options, effectiveTty };
  }
  return { kind: "ok", result, opts: parsed.options, effectiveTty };
}
