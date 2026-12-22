import { readActiveRegistryJson, readRuntimeMeta, sha256Hex } from "@capcli/engine";
import {
  type AuthenticatedPermit,
  type CapcliTransportVerb,
  FROZEN_LIMITS,
  type JcsObject,
  RESERVED_VIEW_PARAMS,
  type RegistryJson,
  type RegistryViewEntry,
  TOKEN_CAGE,
  canonicalizeJcs,
  createCapcliError,
  isJcsObject,
  parseJcs,
} from "@capcli/protocol";
import type { JsonObject, ScopeMetadata, TransportInvocationInput } from "@dyffr/contracts";
import { assertFieldsKnownCore } from "./args.core.js";
import { CAPS_VIEW_ENTRY, toCapsSyncEntitiesCore } from "./caps-sync.core.js";
import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core.js";
import type { CapcliTransportDeps, SyncSnapshotPayload } from "./dyffr.types.js";
import { mergeBoundaryPaginationCore, toJcsObjectCore, withCursorFooterCore, withFrameMetaCore } from "./jcs-payload.core.js";
import { buildCapsSnapshot } from "./registry-projection.wire.js";
import type { VerbCommandOptions, VerbResult } from "./surface.types.js";
import { extractRegistryViewEntryCore } from "./sync-cache.core.js";
import { buildSyncCryptoProvider } from "./sync-cache.wire.js";
import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, hasRequestedOutFileCore } from "./sync-options.core.js";
import { runSyncReadCycle } from "./sync-read.wire.js";
import { assertKnownStatusSlice, executeWorkspaceView } from "./views.wire.js";

export function resolveRegisteredViewEntry(registry: RegistryJson | null, viewId: string): RegistryViewEntry {
  return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(registry, viewId);
}

export function extractScopeParams(scopeMeta: ScopeMetadata): JsonObject {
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
  const pagination = mergeBoundaryPaginationCore(cycle.frame.json, cycle.pagination, cfg.viewEntry.priority_col, cfg.viewEntry.key_col);
  const data = cfg.buildData ? cfg.buildData(cycle.viewSha256, pagination) : { view: cfg.viewId };
  return {
    verb: cfg.verb,
    stateModified: false,
    data,
    entities: cycle.frame.renderEntities,
    syncFrame:
      cycle.frame.kind === "plan"
        ? undefined
        : {
            kind: cycle.frame.kind,
            token: cycle.frame.token,
            text: withCursorFooterCore(cycle.frame.text, pagination),
            json: withFrameMetaCore(cycle.frame.json, cfg.viewId, pagination),
          },
    nextCommand: cfg.nextCommand,
  };
}

const RESERVED_PARAM_REMEDIES: Readonly<Record<string, string>> = {
  cursor: "view param cursor is reserved; paginate with --after <next_cursor>",
  cursor_priority: "view param cursor_priority is reserved; paginate with --after <next_cursor>",
  offset: "view param offset is not supported; paginate with --after <next_cursor> and params.limit",
  after: "view param after is not supported; paginate with --after <next_cursor>",
  scope_key: "view param scope_key is reserved; scope with --scope-key",
  cut_key: "view param cut_key is reserved",
};

function assertUnreservedViewParams(explicitParams: JsonObject): void {
  for (const key of Object.keys(RESERVED_PARAM_REMEDIES)) {
    if (Object.hasOwn(explicitParams, key)) throw createCapcliError("E_CONTRACT_VIOLATION", RESERVED_PARAM_REMEDIES[key] ?? key, "caller");
  }
  for (const key of RESERVED_VIEW_PARAMS) {
    if (key !== "limit" && Object.hasOwn(explicitParams, key))
      throw createCapcliError("E_CONTRACT_VIOLATION", `view param ${key} is reserved`, "caller");
  }
}

function resolveQueryParams(
  explicitParams: JsonObject,
  verb: Extract<CapcliTransportVerb, "query" | "inspect">,
  limitArg: number | undefined,
): { readonly params: JsonObject; readonly limit: number | undefined } {
  assertUnreservedViewParams(explicitParams);
  const rawLimit = explicitParams["limit"];
  if (rawLimit === undefined) return { params: explicitParams, limit: limitArg };
  if (verb !== "query") throw createCapcliError("E_CONTRACT_VIOLATION", "params.limit is only valid for query; use --limit", "caller");
  if (typeof rawLimit !== "number" || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > FROZEN_LIMITS.MAX_VIEW_ROWS)
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `params.limit must be an integer 1..${FROZEN_LIMITS.MAX_VIEW_ROWS}`,
      "caller",
      typeof rawLimit === "number" ? rawLimit : undefined,
      FROZEN_LIMITS.MAX_VIEW_ROWS,
    );
  return { params: Object.fromEntries(Object.entries(explicitParams).filter(([key]) => key !== "limit")), limit: rawLimit };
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
  const rawParams = input.args["params"];
  let explicitParams: JsonObject = {};
  if (typeof rawParams === "string") {
    try {
      explicitParams = assertJcsObjectCore(parseJcs(rawParams));
    } catch {
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        `invalid params-json for ${verb} ${viewId}; expected a JSON object, @file, or - for stdin`,
        "caller",
      );
    }
  } else if (rawParams !== undefined)
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid params for ${verb} ${viewId}; expected a JSON object`, "caller");
  const resolved = resolveQueryParams(explicitParams, verb, limit);
  const meta = readRuntimeMeta(deps.store);
  const registry = readActiveRegistryJson(deps.store);
  const viewEntry = resolveRegisteredViewEntry(registry, viewId);
  assertFieldsKnownCore(viewId, input.sync.fields, viewEntry);
  const params: JsonObject = { ...resolved.params, ...inspectParams };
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
        resolved.limit,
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
  if (opts.sliceCell !== undefined) assertKnownStatusSlice(deps.store, opts.sliceCell);
  const { caps, writeSeq, activeBundleSha } = buildCapsSnapshot(deps.store, auth, scopeKey, opts, Number.MAX_SAFE_INTEGER);
  assertFieldsKnownCore("caps", input.sync.fields, CAPS_VIEW_ENTRY);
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
