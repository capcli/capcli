import {
  type CapcliVerb,
  CLI_COMMAND_SPECS,
  FROZEN_LIMITS,
  type JcsObject,
  type RegistryViewEntry,
  UnimplementedError,
  createCapcliError,
} from "@capcli/contracts";
import { authenticatePermit, authorizeRight, readActiveBundle } from "@capcli/engine";
import { parseJcs } from "@capcli/sdk";
import type { JsonObject, TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { getDefaultViewEntryCore, isDefaultViewIdCore, resolveInspectTargetCore } from "./default-views.core";
import {
  TRANSPORT_CAPABILITIES,
  assertJcsObjectCore,
  buildParsedCommandFromTransportCore,
  buildQueryParamsCore,
  buildSyncViewOptionsCore,
  buildTransportOkResultCore,
  mapTransportFailureCore,
} from "./dyffr.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import { buildTransportCommandsCore, resolveEffectiveTtyCore } from "./flags.core";
import { formatControlResultCore, pickJsonFieldCore } from "./format.core";
import { writeBinaryFileAdapter } from "./fs.adapter";
import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter, toCaughtFailureAdapter } from "./stdio.adapter";
import type { SurfaceContext, VerbDispatcher, VerbResult } from "./surface.types";
import { extractRegistryViewEntryCore, resolveIfStateViewMetaCore } from "./sync-cache.core";
import { buildSyncCryptoProvider, checkEmitIfState, openSyncCacheDb, resolveDyffrHmac, runSyncReadCycle } from "./sync-cache.wire";

export function createCapcliTransportApp(deps: CapcliTransportDeps, dispatchVerb: VerbDispatcher): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: buildTransportCommandsCore(),
    invoke: (input) => invokeTransport(deps, dispatchVerb, input),
  };
}

async function invokeTransport(
  deps: CapcliTransportDeps,
  dispatchVerb: VerbDispatcher,
  input: TransportInvocationInput,
): Promise<TransportInvocationResult> {
  try {
    const res = await runCommand(deps, dispatchVerb, input);
    const pickPath = input.headers?.["x-capcli-pick"];
    const outFile = input.headers?.["x-capcli-out"];
    const picked = pickPath !== undefined ? { ...res, data: { picked: pickJsonFieldCore(res.data, pickPath) } } : res;
    const rendered =
      input.headers?.["x-capcli-quiet"] === "true" ? "" : formatControlResultCore(picked, picked.isTtyRender ?? false, stringWidthAdapter);
    if (outFile !== undefined && outFile.length > 0) {
      writeBinaryFileAdapter(outFile, new TextEncoder().encode(JSON.stringify(picked.data)));
    }
    return buildTransportOkResultCore(picked, rendered);
  } catch (error) {
    return mapTransportFailureCore(toCaughtFailureAdapter(error), input.traceId || newTraceIdAdapter());
  }
}

function resolveRegisteredViewEntry(registryJson: string | null, viewId: string): RegistryViewEntry {
  return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(registryJson, viewId);
}

function extractPermitToken(deps: CapcliTransportDeps, input: TransportInvocationInput): string | undefined {
  return input.headers?.["x-capcli-permit"] ?? input.authHeader?.replace(/^Bearer\s+/, "") ?? deps.permitToken;
}

function isViewReadVerb(verb: CapcliVerb, targetArg: string): verb is "query" | "inspect" {
  return verb === "query" || (verb === "inspect" && !targetArg.startsWith("resource:"));
}

async function runCommand(deps: CapcliTransportDeps, dispatchVerb: VerbDispatcher, input: TransportInvocationInput): Promise<VerbResult> {
  const cmdSpec = CLI_COMMAND_SPECS.find((c) => c.kind !== "lifecycle" && c.verb !== "mcp" && c.verb === input.command);
  if (cmdSpec === undefined) throw new UnimplementedError(`transport.command(${input.command})`);
  const verb = cmdSpec.verb;
  if (input.args["help"] === true) {
    return { verb, stateModified: false, data: { command: verb, description: cmdSpec.description }, nextCommand: `capcli ${verb}` };
  }
  const authToken = extractPermitToken(deps, input);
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
  const parsed = buildParsedCommandFromTransportCore(verb, input);
  const targetArg = parsed.positional[0] ?? "overview";
  if (isViewReadVerb(verb, targetArg)) {
    const resolved = verb === "inspect" ? resolveInspectTargetCore(targetArg) : { viewId: targetArg, params: {} };
    const viewId = resolved.viewId;
    if (!authorizeRight(auth.rights, `view:${viewId}`)) throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${viewId}`);
    return {
      ...(await runQueryCycle(deps, input, verb, viewId, resolved.params, auth.principal, auth.scope_key)),
      isTtyRender: effectiveTty,
    };
  }
  const scopeOverride = verb === "emit" && input.sync.ifState !== undefined ? checkEmitPreFlight(deps, input, auth.scope_key) : undefined;
  const effectiveParsed = scopeOverride === undefined ? parsed : { ...parsed, options: { ...parsed.options, scopeKey: scopeOverride } };
  const result = await dispatchVerb(ctx, effectiveParsed, deps.store);
  return { ...result, isTtyRender: effectiveTty };
}

async function runQueryCycle(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  verb: "query" | "inspect",
  viewId: string,
  inspectParams: JcsObject,
  principal: string,
  scopeKey: string,
): Promise<VerbResult> {
  const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
  const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, viewId);
  const rawParams = input.args["params"];
  const explicitParams: JsonObject = typeof rawParams === "string" ? assertJcsObjectCore(parseJcs(rawParams)) : buildQueryParamsCore(rawParams);
  const params: JsonObject = { ...inspectParams, ...explicitParams };
  const syncDb = openSyncCacheDb(deps.syncDb);
  try {
    const crypto = buildSyncCryptoProvider(resolveDyffrHmac(deps.syncDb));
    const cycle = await runSyncReadCycle(
      {
        store: deps.store,
        stateDir: deps.stateDir,
        workspaceDir: deps.workspaceDir,
        viewId,
        params,
        scopeKey: input.headers?.["x-capcli-scope"] ?? scopeKey,
        principal,
        crypto,
        syncDb,
        activeBundleSha: meta.active_bundle_sha ?? "",
        view: buildSyncViewOptionsCore(input.sync),
        sinceToken: input.sync.since,
        haveToken: input.sync.have,
      },
      viewEntry,
    );
    return {
      verb,
      stateModified: false,
      data: { view: viewId },
      entities: cycle.frame.renderEntities,
      readEpoch: meta.write_seq,
      syncFrame:
        cycle.frame.kind === "plan"
          ? undefined
          : { kind: cycle.frame.kind, token: cycle.frame.token, text: cycle.frame.text, json: cycle.frame.json },
      nextCommand: `capcli query ${viewId}`,
    };
  } finally {
    syncDb.close();
  }
}

function checkEmitPreFlight(deps: CapcliTransportDeps, input: TransportInvocationInput, scopeKey: string): string {
  const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
  const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
  const metaView = resolveIfStateViewMetaCore(input.sync.ifState ?? "", target);
  const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, metaView.viewId);
  checkEmitIfState(input.sync.ifState ?? "", metaView.viewId, viewEntry, scopeKey, target, metaView.requiredFields, String(meta.write_seq));
  return scopeKey;
}
