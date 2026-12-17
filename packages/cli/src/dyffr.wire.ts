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
import { checkEmitPreFlight, runQueryCycle } from "./dyffr-sync.wire";
import {
  TRANSPORT_CAPABILITIES,
  buildSyncDbConfigCore,
  buildTransportOkResultCore,
  classifyErrorInstanceCore,
  mapTransportFailureCore,
} from "./dyffr.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import { buildTransportCommandsCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./flags.core";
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
    syncDb: buildSyncDbConfigCore(ctx.workspaceDir, ctx.stateDir),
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
    const { result, opts, effectiveTty } = await runCommand(deps, { ...input, traceId }, authRef, remoteArchive);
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
      return mapTransportFailureCore(classifyErrorInstanceCore(finalInfo.err, finalInfo.message, finalInfo.isViewSig, finalInfo.viewSigCode), traceId);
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
  } else if (picked.verb === "query" || picked.verb === "inspect" || (picked.verb === "status" && picked.syncFrame !== undefined)) {
    assertTokenCageCore("leaf", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
  }
  return rendered;
}

async function runCommand(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  authRef: { permitId?: string | undefined },
  remoteArchive?: SourceArchive,
): Promise<{ readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }> {
  const cmdSpec = resolveTransportCommandSpec(input);
  const parsedBase = buildParsedCommandFromTransportCore(cmdSpec.verb, input);
  const resolvedSession = resolveSessionIdCore(parsedBase.options.session, deps.remoteMode ? {} : readEnvMapAdapter());
  const parsed =
    resolvedSession !== parsedBase.options.session ? { ...parsedBase, options: { ...parsedBase.options, session: resolvedSession } } : parsedBase;
  if (parsed.options.help) {
    return {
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
  const { ctx, auth, effectiveTty } = buildTransportContext(deps, input, parsed);
  authRef.permitId = auth.id;
  const targetArg = parsed.positional[0] ?? "";
  if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
    const normalizedInput =
      !effectiveTty && input.headers?.["x-capcli-explicit-format"] !== "1"
        ? { ...input, sync: { ...input.sync, format: "compact" as const } }
        : input;
    return {
      result: await runQueryInspectVerb(deps, normalizedInput, cmdSpec.verb, parsed, auth, targetArg),
      opts: parsed.options,
      effectiveTty,
    };
  }
  if (cmdSpec.verb === "verify" && remoteArchive !== undefined) {
    return {
      result: await runVerifyVerb(deps.store, ctx, parsed.options, remoteArchive),
      opts: parsed.options,
      effectiveTty,
    };
  }
  return { result: await runControlVerb(deps, input, ctx, parsed, auth), opts: parsed.options, effectiveTty };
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
  const dispatched = runInspectTargetProjection(deps.store, deps.stateDir, auth, targetArg, parsed.options);
  if (dispatched.kind === "result") return dispatched.result;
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
): Promise<VerbResult> {
  const scopeKey = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
  const preFlight =
    parsed.verb === "emit" && input.sync.ifState !== undefined
      ? await checkEmitPreFlight(deps, input, auth.principal, scopeKey)
      : undefined;
  const effectiveParsed = preFlight === undefined ? parsed : { ...parsed, options: { ...parsed.options, scopeKey: preFlight.scopeKey } };
  return dispatchControlVerb(deps.store, ctx, effectiveParsed);
}
