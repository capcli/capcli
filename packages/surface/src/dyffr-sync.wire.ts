import { readActiveRegistryJson, readRuntimeMeta } from "@capcli/engine";
import type { VerbResult } from "@capcli/protocol";
import {
  type AuthenticatedPermit,
  type CapcliTransportVerb,
  DiagCode,
  FROZEN_LIMITS,
  type JcsObject,
  RESERVED_VIEW_PARAMS,
  TOKEN_CAGE,
  assertJcsObject,
  canonicalizeJcs,
  createCapcliError,
  fromEntries,
  objectEntries,
  parseJcs,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import type { JsonObject, TransportInvocationInput } from "@dyffr/contracts";
import { assertFieldsKnownCore } from "./args.core.js";
import { CAPS_VIEW_ENTRY, toCapsSyncEntitiesCore } from "./caps-sync.core.js";
import type { CapcliTransportDeps } from "./dyffr.types.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import { buildCapsSnapshot } from "./registry-projection.wire.js";
import { assertKnownStatusSlice } from "./status-verb.wire.js";
import type { VerbCommandOptions } from "./surface.types.js";
import { resolveRegisteredViewEntryCore } from "./sync-entity-policy.core.js";
import { runEntitySyncCycle } from "./sync-entity.wire.js";
import { executeWorkspaceView } from "./view-exec.wire.js";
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
    if (Object.hasOwn(explicitParams, key))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: RESERVED_PARAM_REMEDIES[key] ?? key, culprit: "caller" });
  }
  for (const key of RESERVED_VIEW_PARAMS) {
    if (key !== "limit" && Object.hasOwn(explicitParams, key))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `view param ${key} is reserved`, culprit: "caller" });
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
  if (verb !== "query")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "params.limit is only valid for query; use --limit",
      culprit: "caller",
    });
  if (typeof rawLimit !== "number" || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > FROZEN_LIMITS.MAX_VIEW_ROWS)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `params.limit must be an integer 1..${FROZEN_LIMITS.MAX_VIEW_ROWS}`,
      culprit: "caller",
      measured: typeof rawLimit === "number" ? rawLimit : undefined,
      ceiling: FROZEN_LIMITS.MAX_VIEW_ROWS,
    });
  return { params: fromEntries(objectEntries(explicitParams).filter(([key]) => key !== "limit")), limit: rawLimit };
}

interface QueryCycleInput {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly verb: Extract<CapcliTransportVerb, "query" | "inspect">;
  readonly viewId: string;
  readonly inspectParams: JcsObject;
  readonly principal: string;
  readonly scopeKey: string;
  readonly effectiveTty: boolean;
  readonly limit?: number | undefined;
}

export async function runQueryCycle(cycle: QueryCycleInput): Promise<VerbResult> {
  const { deps, input, verb, viewId, inspectParams, principal, scopeKey, effectiveTty, limit } = cycle;
  const rawParams = input.args["params"];
  let explicitParams: JsonObject = {};
  if (typeof rawParams === "string") {
    try {
      explicitParams = assertJcsObject(parseJcs(rawParams));
    } catch {
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `invalid params-json for ${verb} ${viewId}; expected a JSON object, @file, or - for stdin`,
        culprit: "caller",
      });
    }
  } else if (rawParams !== undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid params for ${verb} ${viewId}; expected a JSON object`,
      culprit: "caller",
    });
  const resolved = resolveQueryParams(explicitParams, verb, limit);
  const meta = readRuntimeMeta(deps.store);
  const registry = readActiveRegistryJson(deps.store);
  const viewEntry = resolveRegisteredViewEntryCore(registry, viewId);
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
      const snap = executeWorkspaceView({
        store: deps.store,
        stateDir: deps.stateDir,
        viewId,
        scopeKey,
        params,
        entry: viewEntry,
        afterKey: input.sync.after,
        activeBundleSha: meta.active_bundle_sha,
        limit: resolved.limit,
      });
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

export function runCapsSyncCycle(args: {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly auth: AuthenticatedPermit;
  readonly scopeKey: string;
  readonly opts: VerbCommandOptions;
  readonly effectiveTty: boolean;
}): Promise<VerbResult> {
  const { deps, input, auth, scopeKey, opts, effectiveTty } = args;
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
