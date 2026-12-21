import { readActiveRegistryJson, readRuntimeMeta, sha256Hex } from "@capcli/engine";
import {
  type AuthenticatedPermit,
  type CapcliTransportVerb,
  type JcsObject,
  type RegistryJson,
  type RegistryViewEntry,
  TOKEN_CAGE,
  canonicalizeJcs,
  isJcsObject,
  parseJcs,
} from "@capcli/protocol";
import type { JsonObject, ScopeMetadata, TransportInvocationInput } from "@dyffr/contracts";
import { CAPS_VIEW_ENTRY, toCapsSyncEntitiesCore } from "./caps-sync.core";
import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core";
import type { CapcliTransportDeps, SyncSnapshotPayload } from "./dyffr.types";
import { toJcsObjectCore } from "./jcs-payload.core";
import { buildCapsSnapshot } from "./registry-projection.wire";
import type { VerbCommandOptions, VerbResult } from "./surface.types";
import { extractRegistryViewEntryCore } from "./sync-cache.core";
import { buildSyncCryptoProvider } from "./sync-cache.wire";
import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, hasRequestedOutFileCore } from "./sync-options.core";
import { runSyncReadCycle } from "./sync-read.wire";
import { executeWorkspaceView } from "./views.wire";

export function resolveRegisteredViewEntry(registry: RegistryJson | null, viewId: string): RegistryViewEntry {
  return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(registry, viewId);
}

export function extractScopeParams(scopeMeta: ScopeMetadata): JsonObject {
  const filters = scopeMeta.canonical_filters;
  return isJcsObject(filters) && isJcsObject(filters["params"]) ? filters["params"] : {};
}

const withItemsAlias = (json: string): string => {
  try {
    const parsed = parseJcs(json);
    if (isJcsObject(parsed) && Array.isArray(parsed["entities"]) && parsed["items"] === undefined) {
      return canonicalizeJcs({ ...parsed, items: parsed["entities"] });
    }
  } catch {
    return json;
  }
  return json;
};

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
  const hasOut = hasRequestedOutFileCore(input);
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
        : { kind: cycle.frame.kind, token: cycle.frame.token, text: cycle.frame.text, json: withItemsAlias(cycle.frame.json) },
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
  limit?: number,
): Promise<VerbResult> {
  const meta = readRuntimeMeta(deps.store);
  const registry = readActiveRegistryJson(deps.store);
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
        limit,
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
  const { caps, writeSeq, activeBundleSha } = buildCapsSnapshot(deps.store, auth, scopeKey, opts, Number.MAX_SAFE_INTEGER);
  const params: JsonObject = {
    attention: Boolean(opts.attention),
    permit_id: auth.id,
    ...(opts.sliceCell !== undefined ? { slice: opts.sliceCell } : {}),
  };
  return runEntitySyncCycle(deps, input, {
    verb: "status",
    viewId: "caps",
    viewEntry: CAPS_VIEW_ENTRY,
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
      viewSha256: computeSnapshotShaCore("caps", toCapsSyncEntitiesCore(caps)),
      pagination: { has_more: false, next_cursor: null },
    }),
    buildData: () => toJcsObjectCore(caps),
  });
}

function computeSnapshotShaCore(viewId: string, items: readonly JcsObject[]): string {
  return sha256Hex(canonicalizeJcs({ view: viewId, items }));
}
