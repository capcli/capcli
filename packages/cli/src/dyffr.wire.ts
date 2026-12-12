import { authenticatePermit, readAppliedBundle, readRuntimeMeta } from "@capcli/engine";
import { CapcliDomainError, UnimplementedError } from "@capcli/protocol";
import { parseJcs } from "@capcli/sdk";
import {
  type JsonObject,
  type TransportApp,
  type TransportInvocationInput,
  type TransportInvocationResult,
  ViewSigError,
} from "@dyffr/contracts";
import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core";
import {
  assertJcsObjectCore,
  buildParsedCommandFromTransportCore,
  buildQueryParamsCore,
  buildSyncViewOptionsCore,
  buildTransportCommandsCore,
  buildTransportOkResultCore,
  mapTransportFailureCore,
} from "./dyffr.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import { resolveEffectiveTtyCore } from "./flags.core";
import { formatControlResultCore, pickJsonFieldCore } from "./format.core";
import { writeBinaryFileAdapter } from "./fs.adapter";
import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter } from "./stdio.adapter";
import type { CapcliVerb, CaughtFailure, SurfaceContext, VerbResult } from "./surface.types";
import { extractRegistryViewEntryCore, resolveIfStateViewMetaCore } from "./sync-cache.core";
import { buildSyncCryptoProvider, checkEmitIfState, openSyncCacheDb, resolveDyffrHmac, runSyncReadCycle } from "./sync-cache.wire";
import { dispatchVerb } from "./verbs.wire";

const TRANSPORT_VERBS: Readonly<Record<string, CapcliVerb>> = {
  query: "query",
  inspect: "inspect",
  emit: "emit",
  status: "status",
  verify: "verify",
  apply: "apply",
  permit: "permit",
  data: "data",
};

export function createCapcliTransportApp(deps: CapcliTransportDeps): TransportApp {
  return {
    name: "capcli",
    version: 1,
    capabilities: { baseline: true, merkle: true, wal: false, gate: false },
    commands: buildTransportCommandsCore(),
    invoke: (input) => invokeTransport(deps, input),
  };
}

function toCaughtFailure(error: unknown): CaughtFailure {
  if (error instanceof CapcliDomainError) return { kind: "capcli", diagnostic: error.diagnostic, exitCode: error.exitCode };
  if (error instanceof ViewSigError) return { kind: "viewsig", code: error.code, message: error.message };
  return { kind: "other", message: error instanceof Error ? error.message : String(error) };
}

async function invokeTransport(deps: CapcliTransportDeps, input: TransportInvocationInput): Promise<TransportInvocationResult> {
  try {
    const res = await runCommand(deps, input);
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
    return mapTransportFailureCore(toCaughtFailure(error), input.traceId || newTraceIdAdapter());
  }
}

function buildTransportContext(deps: CapcliTransportDeps, input: TransportInvocationInput, isTty: boolean): SurfaceContext {
  const permitToken = input.headers?.["x-capcli-permit"] ?? input.authHeader?.replace(/^Bearer\s+/, "") ?? deps.permitToken;
  return {
    workspaceDir: deps.workspaceDir,
    stateDir: deps.stateDir,
    storePath: deps.store.dbPath,
    outputFormat: input.sync.format ?? "compact",
    isTty,
    endpoint: deps.endpoint,
    permitToken,
    peerUid: deps.peerUid,
    hostUid: deps.hostUid,
  };
}

async function runCommand(deps: CapcliTransportDeps, input: TransportInvocationInput): Promise<VerbResult> {
  const verb = TRANSPORT_VERBS[input.command];
  if (verb === undefined) throw new UnimplementedError(`transport.command(${input.command})`);
  const authToken = input.headers?.["x-capcli-permit"] ?? input.authHeader?.replace(/^Bearer\s+/, "") ?? deps.permitToken;
  const auth = authenticatePermit(deps.store, { bearerToken: authToken, peerUid: deps.peerUid, hostUid: deps.hostUid });
  const effectiveTty = resolveEffectiveTtyCore(deps.isTty, auth.principal, readEnvMapAdapter());
  const ctx = buildTransportContext(deps, input, effectiveTty);
  const parsed = buildParsedCommandFromTransportCore(verb, input);
  if (verb === "query" || (verb === "inspect" && isDefaultViewIdCore(parsed.positional[0] ?? ""))) {
    return {
      ...(await runQueryCycle(deps, input, verb, parsed.positional[0] ?? "overview", auth.principal, auth.scope_key)),
      isTtyRender: effectiveTty,
    };
  }
  const preFlight = verb === "emit" && input.sync.ifState !== undefined ? checkEmitPreFlight(deps, input, auth.scope_key) : undefined;
  const effectiveParsed =
    preFlight === undefined
      ? parsed
      : { ...parsed, options: { ...parsed.options, expectedEpoch: preFlight.expectedEpoch, scopeKey: preFlight.scopeKey } };
  const result = await dispatchVerb(ctx, effectiveParsed, deps.store);
  return { ...result, isTtyRender: effectiveTty };
}

async function runQueryCycle(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  verb: "query" | "inspect",
  viewId: string,
  principal: string,
  scopeKey: string,
): Promise<VerbResult> {
  const meta = readRuntimeMeta(deps.store);
  const activeBundle = meta.active_bundle_sha !== null ? readAppliedBundle(deps.store, meta.active_bundle_sha) : null;
  const viewEntry = isDefaultViewIdCore(viewId)
    ? getDefaultViewEntryCore(viewId)
    : extractRegistryViewEntryCore(activeBundle?.registry_json ?? null, viewId);
  const rawParams = input.args["params"];
  const params: JsonObject = typeof rawParams === "string" ? assertJcsObjectCore(parseJcs(rawParams)) : buildQueryParamsCore(rawParams);
  const syncDb = openSyncCacheDb(deps.syncDb);
  try {
    const crypto = buildSyncCryptoProvider(resolveDyffrHmac(deps.syncDb));
    const cycle = await runSyncReadCycle(
      {
        store: deps.store,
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

function checkEmitPreFlight(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  scopeKey: string,
): { readonly expectedEpoch: number; readonly scopeKey: string } {
  const meta = readRuntimeMeta(deps.store);
  const activeBundle = meta.active_bundle_sha !== null ? readAppliedBundle(deps.store, meta.active_bundle_sha) : null;
  const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
  const metaView = resolveIfStateViewMetaCore(input.sync.ifState ?? "", target);
  const viewEntry = extractRegistryViewEntryCore(activeBundle?.registry_json ?? null, metaView.viewId);
  const casEpoch = checkEmitIfState(
    input.sync.ifState ?? "",
    metaView.viewId,
    viewEntry,
    scopeKey,
    target,
    metaView.requiredFields,
    String(meta.write_seq),
  );
  return { expectedEpoch: casEpoch, scopeKey };
}
