import { authenticatePermit, readAppliedBundle, readRuntimeMeta } from "@capcli/engine";
import { parseJcs } from "@capcli/sdk";
import type { JsonObject, TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { isDefaultViewIdCore } from "./default-views.core";
import {
  buildParsedCommandFromTransportCore,
  buildSyncViewOptionsCore,
  buildTransportCommandsCore,
  buildTransportOkResultCore,
  mapTransportFailureCore,
} from "./dyffr.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import { rejectUnimplementedCore } from "./errors.core";
import { formatControlResultCore } from "./format.core";
import { buildQueryParamsCore, buildTransportRpcPayloadCore, narrowJcsRecordCore } from "./jcs-record.core";
import { invokeRpcVerb } from "./rpc.wire";
import { newTraceIdAdapter, stringWidthAdapter, tryCatchAsyncAdapter } from "./stdio.adapter";
import type { CapcliVerb, SurfaceContext, VerbResult } from "./surface.types";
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

function invokeTransport(deps: CapcliTransportDeps, input: TransportInvocationInput): Promise<TransportInvocationResult> {
  return tryCatchAsyncAdapter(
    async () => {
      const res = await runCommand(deps, input);
      return buildTransportOkResultCore(res, formatControlResultCore(res, false, stringWidthAdapter));
    },
    (failure) => mapTransportFailureCore(failure, input.traceId || newTraceIdAdapter()),
  );
}

function buildTransportContext(deps: CapcliTransportDeps, input: TransportInvocationInput): SurfaceContext {
  const permitToken = input.headers?.["x-capcli-permit"] ?? input.authHeader?.replace(/^Bearer\s+/, "") ?? deps.permitToken;
  return {
    workspaceDir: deps.workspaceDir,
    stateDir: deps.stateDir,
    storePath: deps.store.dbPath,
    outputFormat: input.sync.format ?? "compact",
    isTty: false,
    endpoint: deps.endpoint,
    permitToken,
    peerUid: deps.peerUid,
    hostUid: deps.hostUid,
  };
}

async function runCommand(deps: CapcliTransportDeps, input: TransportInvocationInput): Promise<VerbResult> {
  const verb = TRANSPORT_VERBS[input.command];
  if (verb === undefined) return rejectUnimplementedCore(`transport.command(${input.command})`);
  const ctx = buildTransportContext(deps, input);
  const parsed = buildParsedCommandFromTransportCore(verb, input);
  if (deps.endpoint !== undefined) {
    const remote = await invokeRpcVerb(
      deps.endpoint,
      {
        verb: parsed.verb,
        payload: buildTransportRpcPayloadCore(input.args),
        scopeKey: parsed.options.scopeKey,
        intent: parsed.options.intent,
      },
      ctx.permitToken,
    );
    return {
      verb: parsed.verb,
      stateModified: remote.state_modified,
      data: narrowJcsRecordCore(remote.data),
      nextCommand: "capcli status",
    };
  }
  const auth = authenticatePermit(deps.store, { bearerToken: ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
  if (verb === "query" || (verb === "inspect" && isDefaultViewIdCore(parsed.positional[0] ?? ""))) {
    return runQueryCycle(deps, input, verb, parsed.positional[0] ?? "overview", auth.principal, auth.scope_key);
  }
  if (verb === "emit" && input.sync.ifState !== undefined) checkEmitPreFlight(deps, input, auth.scope_key);
  return dispatchVerb(ctx, parsed);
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
  const viewEntry = extractRegistryViewEntryCore(activeBundle?.registry_json ?? null, viewId);
  const rawParams = input.args["params"];
  const params: JsonObject = typeof rawParams === "string" ? narrowJcsRecordCore(parseJcs(rawParams)) : buildQueryParamsCore(rawParams);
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

function checkEmitPreFlight(deps: CapcliTransportDeps, input: TransportInvocationInput, scopeKey: string): void {
  const meta = readRuntimeMeta(deps.store);
  const activeBundle = meta.active_bundle_sha !== null ? readAppliedBundle(deps.store, meta.active_bundle_sha) : null;
  const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
  const metaView = resolveIfStateViewMetaCore(input.sync.ifState ?? "", target);
  const viewEntry = extractRegistryViewEntryCore(activeBundle?.registry_json ?? null, metaView.viewId);
  checkEmitIfState(input.sync.ifState ?? "", metaView.viewId, viewEntry, scopeKey, target, metaView.requiredFields, String(meta.write_seq));
}
