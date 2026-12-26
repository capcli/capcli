import { readRuntimeMeta } from "@capcli/engine";
import {
  type CapcliTransportVerb,
  DiagCode,
  FROZEN_LIMITS,
  type JcsObject,
  RESERVED_VIEW_PARAMS,
  TOKEN_CAGE,
  assertJcsObject,
  createCapcliError,
  fromEntries,
  objectEntries,
  parseJcs,
} from "@capcli/protocol";
import type { JsonObject, TransportInvocationInput } from "@dyffr/contracts";
import { assertFieldsKnownCore } from "./args.core.js";
import { runExternalQueryCycle } from "./external-query.wire.js";
import { readActiveRegistryJson } from "./store.wire.js";
import type { VerbResult } from "./surface.types.js";
import { parseExternalViewTargetCore, resolveRegisteredViewEntryCore } from "./sync-entity-policy.core.js";
import { runEntitySyncCycle } from "./sync-entity.wire.js";
import type { CapcliTransportDeps } from "./transport.types.js";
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
  if (verb === "query" && parseExternalViewTargetCore(viewId) !== null) {
    return runExternalQueryCycle({
      deps,
      input,
      target: viewId,
      params: { ...resolved.params, ...inspectParams },
      principal,
      scopeKey,
      effectiveTty,
      limit: resolved.limit,
    });
  }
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
