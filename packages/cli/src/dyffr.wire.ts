import { assertEnvMatch, authenticatePermit, authorizeRight, narrowScopeKey, readActiveBundle } from "@capcli/engine";
import { parseRegistryJson, recordDenialAndCheckThrash } from "@capcli/governance";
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
import { isJcsObject } from "@capcli/sdk";
import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { resolveInspectTargetCore } from "./default-views.core";
import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
import { checkEmitPreFlight, runQueryCycle } from "./dyffr-sync.wire";
import { TRANSPORT_CAPABILITIES, buildSyncDbConfigCore, buildTransportOkResultCore, mapTransportFailureCore } from "./dyffr.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import { buildTransportCommandsCore, resolveEffectiveTtyCore } from "./flags.core";
import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
import { writeBinaryFileAdapter } from "./fs.adapter";
import { newTraceIdAdapter, nowMsCliAdapter, readEnvMapAdapter, stringWidthAdapter, toCaughtFailureAdapter } from "./stdio.adapter";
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
  const authRef: { permitId?: string | undefined } = {};
  try {
    const { result, opts, effectiveTty } = await runCommand(deps, input, authRef, remoteArchive);
    const pickSource =
      result.entities !== undefined && result.entities.length > 0 && isJcsObject(result.entities[0]) ? result.entities[0] : result.data;
    const picked =
      opts.pick !== undefined ? { ...result, syncFrame: undefined, data: { picked: pickJsonFieldCore(pickSource, opts.pick) } } : result;
    const rendered = renderTransportOutput(picked, opts, input, effectiveTty, deps.remoteMode === true);
    return buildTransportOkResultCore(picked, rendered);
  } catch (error) {
    if (error instanceof CapcliDomainError) {
      const finalError = recordDenialThrash(deps, authRef.permitId, input, error);
      return mapTransportFailureCore(toCaughtFailureAdapter(finalError), input.traceId || newTraceIdAdapter());
    }
    return mapTransportFailureCore(toCaughtFailureAdapter(error), input.traceId || newTraceIdAdapter());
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
  if (!remoteMode && outFile !== undefined && outFile.length > 0) {
    writeBinaryFileAdapter(outFile, new TextEncoder().encode(JSON.stringify(picked.data)));
  } else if (input.sync.format === "json") {
    assertTokenCageCore("json", utf8ByteLenCore(picked.syncFrame?.json ?? JSON.stringify(picked.data)));
  } else if (picked.verb === "query" || picked.verb === "inspect") {
    assertTokenCageCore("leaf", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
  }
  return rendered;
}

function runInspectResource(deps: CapcliTransportDeps, resourceTarget: string): VerbResult {
  const resourceId = resourceTarget.slice(9);
  const { bundle } = readActiveBundle(deps.store);
  const spec = bundle !== null ? parseRegistryJson(bundle.registry_json).resources[resourceId] : undefined;
  if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${resourceId}`);
  return {
    verb: "inspect",
    stateModified: false,
    data: { id: spec.id, operations: Object.keys(spec.operations), webhook: spec.webhook !== undefined },
    nextCommand: "capcli status",
  };
}

async function runCommand(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  authRef: { permitId?: string | undefined },
  remoteArchive?: SourceArchive,
): Promise<{ readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }> {
  const cmdSpec = resolveTransportCommandSpec(input);
  const parsed = buildParsedCommandFromTransportCore(cmdSpec.verb, input);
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
  const targetArg = parsed.positional[0] ?? "overview";
  if (cmdSpec.verb === "inspect" && targetArg.startsWith("resource:")) {
    if (!authorizeRight(auth.rights, `view:${targetArg}`))
      throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${targetArg}`);
    return { result: runInspectResource(deps, targetArg), opts: parsed.options, effectiveTty };
  }
  if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
    const normalizedInput =
      auth.principal !== "human" && input.headers?.["x-capcli-explicit-format"] !== "1"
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
  if (parsed.options.env !== undefined) assertEnvMatch(deps.store, parsed.options.env);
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
  const resolved = verb === "inspect" ? resolveInspectTargetCore(targetArg) : { viewId: targetArg, params: {} };
  if (!authorizeRight(auth.rights, `view:${resolved.viewId}`)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${resolved.viewId}`);
  }
  const readScope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
  return runQueryCycle(deps, input, verb, resolved.viewId, resolved.params, auth.principal, readScope);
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
    parsed.verb === "emit" && input.sync.ifState !== undefined ? checkEmitPreFlight(deps, input, auth.principal, scopeKey) : undefined;
  const effectiveParsed =
    preFlight === undefined
      ? parsed
      : {
          ...parsed,
          options: {
            ...parsed.options,
            scopeKey: preFlight.scopeKey,
            expectedEpoch: parsed.options.expectedEpoch ?? preFlight.expectedEpoch,
          },
        };
  return dispatchControlVerb(deps.store, ctx, effectiveParsed);
}
