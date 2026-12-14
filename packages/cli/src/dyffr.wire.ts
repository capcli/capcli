import { assertEnvMatch, authenticatePermit, authorizeRight, readActiveBundle } from "@capcli/engine";
import { parseRegistryJson } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  CLI_COMMAND_SPECS,
  type CapcliTransportVerb,
  type CliCommandSpec,
  FROZEN_LIMITS,
  type SourceArchive,
  UnimplementedError,
  createCapcliError,
} from "@capcli/protocol";
import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { resolveInspectTargetCore } from "./default-views.core";
import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
import { checkEmitPreFlight, runQueryCycle } from "./dyffr-sync.wire";
import { TRANSPORT_CAPABILITIES, buildTransportOkResultCore, mapTransportFailureCore } from "./dyffr.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import { buildTransportCommandsCore, resolveEffectiveTtyCore } from "./flags.core";
import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
import { writeBinaryFileAdapter } from "./fs.adapter";
import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter, toCaughtFailureAdapter } from "./stdio.adapter";
import { runVerifyVerb } from "./surface-verify.wire";
import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbDispatcher, VerbResult } from "./surface.types";

export function createCapcliTransportApp(deps: CapcliTransportDeps, dispatchVerb: VerbDispatcher): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: buildTransportCommandsCore(),
    invoke: (input) => invokeCapcliTransport(deps, dispatchVerb, input),
  };
}

export async function invokeCapcliTransport(
  deps: CapcliTransportDeps,
  dispatchVerb: VerbDispatcher,
  input: TransportInvocationInput,
  remoteArchive?: SourceArchive,
): Promise<TransportInvocationResult> {
  try {
    const { result, opts } = await runCommand(deps, dispatchVerb, input, remoteArchive);
    const picked =
      opts.pick !== undefined ? { ...result, syncFrame: undefined, data: { picked: pickJsonFieldCore(result.data, opts.pick) } } : result;
    const rendered = renderTransportOutput(picked, opts, input);
    return buildTransportOkResultCore(picked, rendered);
  } catch (error) {
    return mapTransportFailureCore(toCaughtFailureAdapter(error), input.traceId || newTraceIdAdapter());
  }
}

function renderTransportOutput(picked: VerbResult, opts: VerbCommandOptions, input: TransportInvocationInput): string {
  const rendered = opts.quiet ? "" : formatControlResultCore(picked, picked.isTtyRender ?? false, stringWidthAdapter);
  const outFile = opts.out;
  if (outFile !== undefined && outFile.length > 0) {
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
  dispatchVerb: VerbDispatcher,
  input: TransportInvocationInput,
  remoteArchive?: SourceArchive,
): Promise<{ readonly result: VerbResult; readonly opts: ParsedCommand["options"] }> {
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
    };
  }
  const { ctx, auth, effectiveTty } = buildTransportContext(deps, input, parsed);
  const targetArg = parsed.positional[0] ?? "overview";
  if (cmdSpec.verb === "inspect" && targetArg.startsWith("resource:")) {
    return { result: { ...runInspectResource(deps, targetArg), isTtyRender: effectiveTty }, opts: parsed.options };
  }
  if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
    const result = await runQueryInspectVerb(deps, input, cmdSpec.verb, parsed, auth, targetArg, effectiveTty);
    return { result, opts: parsed.options };
  }
  if (cmdSpec.verb === "verify" && remoteArchive !== undefined) {
    return {
      result: { ...(await runVerifyVerb(deps.store, ctx, parsed.options, remoteArchive)), isTtyRender: effectiveTty },
      opts: parsed.options,
    };
  }
  const result = await runMutateVerb(deps, dispatchVerb, input, ctx, parsed, auth, effectiveTty);
  return { result, opts: parsed.options };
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
  const authToken =
    input.headers?.["x-capcli-permit"] ?? input.authHeader?.replace(/^Bearer\s+/, "") ?? parsed.options.permit ?? deps.permitToken;
  const auth = authenticatePermit(deps.store, { bearerToken: authToken, peerUid: deps.peerUid, hostUid: deps.hostUid });
  const effectiveTty = resolveEffectiveTtyCore(deps.isTty, auth.principal, readEnvMapAdapter());
  const ctx: SurfaceContext = {
    workspaceDir: deps.workspaceDir,
    stateDir: deps.stateDir,
    storePath: deps.store.dbPath,
    outputFormat: input.sync.format ?? "compact",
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
  effectiveTty: boolean,
): Promise<VerbResult> {
  const resolved = verb === "inspect" ? resolveInspectTargetCore(targetArg) : { viewId: targetArg, params: {} };
  if (!authorizeRight(auth.rights, `view:${resolved.viewId}`)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${resolved.viewId}`);
  }
  const readScope = parsed.options.scopeKey ?? auth.scope_key;
  const result = await runQueryCycle(deps, input, verb, resolved.viewId, resolved.params, auth.principal, readScope);
  return { ...result, isTtyRender: effectiveTty };
}

async function runMutateVerb(
  deps: CapcliTransportDeps,
  dispatchVerb: VerbDispatcher,
  input: TransportInvocationInput,
  ctx: SurfaceContext,
  parsed: ParsedCommand,
  auth: AuthenticatedPermit,
  effectiveTty: boolean,
): Promise<VerbResult> {
  const preFlight =
    parsed.verb === "emit" && input.sync.ifState !== undefined ? checkEmitPreFlight(deps, input, auth.scope_key) : undefined;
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
  const result = await dispatchVerb(ctx, effectiveParsed, deps.store);
  return { ...result, isTtyRender: effectiveTty };
}
