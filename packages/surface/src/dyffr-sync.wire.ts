import { readActiveBundle, readActiveState } from "@capcli/engine";
import {
  type AuthenticatedPermit,
  type CapcliTransportVerb,
  type JcsObject,
  type JcsValue,
  type RegistryJson,
  type RegistryViewEntry,
  TOKEN_CAGE,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import { type FramePayload, type JsonObject, type ScopeMetadata, type TransportInvocationInput, ViewSigError } from "@dyffr/contracts";
import { parseToken } from "@dyffr/viewsig";
import { toJcsObjectCore } from "./caps-projection.core";
import { getCapsViewEntryCore, getDefaultViewEntryCore, isDefaultViewIdCore, toCapsSyncEntitiesCore } from "./default-views.core";
import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, extractFenceTargetKeyCore } from "./dyffr.core";
import type { CapcliTransportDeps, EmitPreFlightResult, SyncSnapshotPayload } from "./dyffr.types";
import { readPayloadFileSafeAdapter } from "./fs.adapter";
import { buildCapsSnapshot } from "./registry-projection.wire";
import type { VerbCommandOptions, VerbResult } from "./surface.types";
import { extractRegistryViewEntryCore } from "./sync-cache.core";
import { buildSyncCryptoProvider, checkEmitIfState, runSyncReadCycle } from "./sync-cache.wire";
import { executeWorkspaceView } from "./views.wire";

function resolveRegisteredViewEntry(registry: RegistryJson | null, viewId: string): RegistryViewEntry {
  return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(registry, viewId);
}

function extractScopeParams(scopeMeta: ScopeMetadata): JsonObject {
  const filters = scopeMeta.canonical_filters;
  return isJcsObject(filters) && isJcsObject(filters["params"]) ? filters["params"] : {};
}

async function runEntitySyncCycle(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  cfg: {
    readonly verb: Extract<CapcliTransportVerb, "query" | "inspect" | "status">;
    readonly viewId: string;
    readonly viewEntry: RegistryViewEntry;
    readonly params: JsonObject;
    readonly principal: string;
    readonly scopeKey: string;
    readonly writeSeq: number;
    readonly effectiveTty: boolean;
    readonly activeBundleSha: string;
    readonly maxBudgetDefault: number;
    readonly nextCommand: string;
    readonly loadSnapshot: () => SyncSnapshotPayload;
    readonly buildData?: (viewSha256: string, pagination: SyncSnapshotPayload["pagination"]) => JcsObject;
  },
): Promise<VerbResult> {
  const outArg = input.args["out"];
  const hasOut = (typeof outArg === "string" && outArg.length > 0) || (input.headers?.["x-capcli-out"]?.length ?? 0) > 0;
  const viewOpts = {
    ...buildSyncViewOptionsCore(input.sync),
    budget: enforceHeadlessBudgetCore(input.sync.budget, cfg.effectiveTty, hasOut, cfg.maxBudgetDefault),
  };
  const cycle = await runSyncReadCycle(
    {
      viewId: cfg.viewId,
      params: cfg.params,
      scopeKey: cfg.scopeKey,
      principal: cfg.principal,
      crypto: buildSyncCryptoProvider(deps.syncDb),
      syncDb: deps.syncDbHandle,
      protocolVer: deps.syncDb.protocolVer,
      currWriteSeq: cfg.writeSeq,
      activeBundleSha: cfg.activeBundleSha,
      view: viewOpts,
      sinceToken: input.sync.since,
      haveToken: input.sync.have,
      loadSnapshot: cfg.loadSnapshot,
    },
    cfg.viewEntry,
  );
  const data = cfg.buildData ? cfg.buildData(cycle.viewSha256, cycle.pagination) : { view: cfg.viewId };
  return {
    verb: cfg.verb,
    stateModified: false,
    data,
    entities: cycle.frame.renderEntities,
    syncFrame:
      cycle.frame.kind === "plan"
        ? undefined
        : { kind: cycle.frame.kind, token: cycle.frame.token, text: cycle.frame.text, json: cycle.frame.json },
    nextCommand: cfg.nextCommand,
  };
}

export async function runQueryCycle(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  verb: Extract<CapcliTransportVerb, "query" | "inspect">,
  viewId: string,
  inspectParams: JcsObject,
  principal: string,
  scopeKey: string,
  effectiveTty: boolean,
): Promise<VerbResult> {
  const { meta, registry } = readActiveState(deps.store);
  const viewEntry = resolveRegisteredViewEntry(registry, viewId);
  const rawParams = input.args["params"];
  let explicitParams: JsonObject = {};
  if (typeof rawParams === "string") explicitParams = assertJcsObjectCore(parseJcs(rawParams));
  else if (isJcsObject(rawParams)) explicitParams = rawParams;
  const params: JsonObject = { ...explicitParams, ...inspectParams };
  return runEntitySyncCycle(deps, input, {
    verb,
    viewId,
    viewEntry,
    params,
    principal,
    scopeKey,
    writeSeq: meta.write_seq,
    effectiveTty,
    activeBundleSha: meta.active_bundle_sha ?? "",
    maxBudgetDefault: TOKEN_CAGE.L3_LEAF_TOKENS,
    nextCommand: `capcli query ${viewId}`,
    loadSnapshot: () => {
      const snap = executeWorkspaceView(
        deps.store,
        deps.stateDir,
        viewId,
        scopeKey,
        params,
        viewEntry,
        input.sync.after,
        meta.active_bundle_sha,
      );
      return {
        items: snap.items,
        readEpoch: snap.readEpoch,
        viewSha256: snap.envelope.view_sha256,
        resultSha256: snap.envelope.result_sha256,
        pagination: snap.envelope.pagination,
      };
    },
    buildData: (viewSha256, pagination) => ({ view: viewId, view_sha256: viewSha256, pagination: { ...pagination } }),
  });
}

export function runCapsSyncCycle(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: VerbCommandOptions,
  effectiveTty: boolean,
): Promise<VerbResult> {
  const { caps, writeSeq, activeBundleSha } = buildCapsSnapshot(deps.store, auth, scopeKey, opts);
  const params: JsonObject = {
    attention: Boolean(opts.attention),
    permit_id: auth.id,
    ...(opts.sliceCell !== undefined ? { slice: opts.sliceCell } : {}),
  };
  return runEntitySyncCycle(deps, input, {
    verb: "status",
    viewId: "caps",
    viewEntry: getCapsViewEntryCore(),
    params,
    principal: auth.principal,
    scopeKey,
    writeSeq,
    effectiveTty,
    activeBundleSha,
    maxBudgetDefault: TOKEN_CAGE.L2_CAPS_TOKENS,
    nextCommand: caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify",
    loadSnapshot: () => ({
      items: toCapsSyncEntitiesCore(caps),
      readEpoch: writeSeq,
      viewSha256: "",
      pagination: { has_more: false, next_cursor: null },
    }),
    buildData: () => toJcsObjectCore(caps),
  });
}

export function runTurnsSyncCycle(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  cfg: {
    readonly params: JcsObject;
    readonly data: JcsObject;
    readonly items: readonly JcsObject[];
    readonly principal: string;
    readonly scopeKey: string;
    readonly effectiveTty: boolean;
    readonly nextCommand: string;
  },
): Promise<VerbResult> {
  const { meta } = readActiveBundle(deps.store);
  return runEntitySyncCycle(deps, input, {
    verb: "inspect",
    viewId: "turns",
    viewEntry: getDefaultViewEntryCore("turns"),
    params: cfg.params,
    principal: cfg.principal,
    scopeKey: cfg.scopeKey,
    writeSeq: meta.write_seq,
    effectiveTty: cfg.effectiveTty,
    activeBundleSha: meta.active_bundle_sha ?? "",
    maxBudgetDefault: TOKEN_CAGE.L3_LEAF_TOKENS,
    nextCommand: cfg.nextCommand,
    loadSnapshot: () => ({
      items: cfg.items,
      readEpoch: meta.write_seq,
      viewSha256: "",
      pagination: { has_more: false, next_cursor: null },
    }),
    buildData: () => cfg.data,
  });
}

function resolveEmitFencePayload(
  rawPayload: JcsValue | undefined,
  fixtureName: JcsValue | undefined,
  target: string,
  workspaceDir: string,
  registry: RegistryJson | null,
  remoteMode: boolean,
): JcsObject {
  if (typeof rawPayload === "string" && rawPayload.length > 0) {
    if (remoteMode && rawPayload.startsWith("@")) {
      throw createCapcliError("E_CONTRACT_VIOLATION", "remote emit cannot reference server @file payloads", "caller");
    }
    const text = rawPayload.startsWith("@") ? readPayloadFileSafeAdapter(rawPayload.slice(1), workspaceDir) : rawPayload;
    return assertJcsObjectCore(parseJcs(text));
  }
  if (isJcsObject(rawPayload)) return rawPayload;
  if (typeof fixtureName === "string" && registry !== null && target.length > 0) {
    const parsedTarget = parseSignalTarget(target);
    if (parsedTarget.kind !== "cell") return {};
    const hit = registry.cells[parsedTarget.cellId]?.fixtures.find((f) => f.name === fixtureName);
    if (hit === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown fixture ${fixtureName} on ${parsedTarget.cellId}`);
    return isJcsObject(hit.payload) ? hit.payload : {};
  }
  return {};
}

export async function checkEmitPreFlight(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  principal: string,
  scopeKey: string,
): Promise<EmitPreFlightResult> {
  const { meta, registry } = readActiveState(deps.store);
  const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
  const payloadObj = resolveEmitFencePayload(
    input.args["payload"],
    input.args["fixture"],
    target,
    deps.workspaceDir,
    registry,
    deps.remoteMode === true,
  );
  const tok = parseToken(input.sync.ifState ?? "");
  const scope = tok.scope;
  if (scope === null || scope.length === 0) {
    throw new ViewSigError("INVALID_TOKEN", "--if-state token missing scope");
  }
  const syncDb = deps.syncDbHandle;
  const scopeMeta = syncDb.getScopeMeta(scope);
  if (scopeMeta === null) {
    throw new ViewSigError("SCOPE_MISMATCH", `unknown scope ${scope}`);
  }
  if (scopeMeta.command === "caps" || scopeMeta.command === "turns") {
    throw new ViewSigError("SCOPE_MISMATCH", `${scopeMeta.command} token cannot be used as --if-state fence`);
  }
  const viewEntry = resolveRegisteredViewEntry(registry, scopeMeta.command);
  const targetKey = extractFenceTargetKeyCore(target, payloadObj, viewEntry, registry);
  const scopedParams = extractScopeParams(scopeMeta);
  return checkEmitIfState(
    deps.syncDb.protocolVer,
    tok,
    scopeMeta,
    viewEntry,
    principal,
    scopeKey,
    scopedParams,
    buildSyncCryptoProvider(deps.syncDb),
    targetKey,
    viewEntry.fence_cols,
    String(meta.write_seq),
    meta.active_bundle_sha ?? "",
    syncDb,
    () => {
      const snap = executeWorkspaceView(
        deps.store,
        deps.stateDir,
        scopeMeta.command,
        scopeKey,
        scopedParams,
        viewEntry,
        tok.viewSig?.afterKey,
        meta.active_bundle_sha,
      );
      return {
        items: snap.items,
        readEpoch: snap.readEpoch,
        viewSha256: snap.envelope.view_sha256,
        resultSha256: snap.envelope.result_sha256,
        pagination: snap.envelope.pagination,
      };
    },
  );
}

export async function runPostEmitSyncFrame(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  scopeMeta: ScopeMetadata,
  principal: string,
  scopeKey: string,
  effectiveTty: boolean,
): Promise<{ readonly syncFrame: FramePayload | undefined; readonly entities: readonly JcsObject[] | undefined }> {
  const viewId = scopeMeta.command;
  const nextInput: TransportInvocationInput = {
    ...input,
    args: { ...(input.args["out"] !== undefined ? { out: input.args["out"] } : {}), params: extractScopeParams(scopeMeta) },
    sync: { ...input.sync, since: input.sync.ifState, ifState: undefined },
  };
  const cycle = await runQueryCycle(deps, nextInput, "query", viewId, {}, principal, scopeKey, effectiveTty);
  return { syncFrame: cycle.syncFrame, entities: cycle.entities };
}
