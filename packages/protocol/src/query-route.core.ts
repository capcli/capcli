import { assertClosedKeys, optEnum, optField, optInt, optStr, reqNonEmptyStr, reqObj } from "./decode.core.js";
import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import type { ViewEnvelope } from "./engine.types.js";
import { TAINT_VALUES } from "./enums.core.js";
import { assertEntityId } from "./ids.core.js";
import type { QueryRouteRequest, QueryRouteResult } from "./ipc.types.js";
import { canonicalizeJcs } from "./jcs.core.js";
import { FROZEN_LIMITS } from "./limits.core.js";
import { fromEntries, objectEntries } from "./object.core.js";
import { resolvedViewSpecOfJcsCore } from "./view-def.core.js";
import type { JcsObject, TurnViewData } from "./wire.types.js";

export const queryRouteRequestOfParamsCore = (params: JcsObject): QueryRouteRequest => {
  assertClosedKeys(
    params,
    ["provider", "view", "scope_key", "params", "max_taint", "min_commit_seq", "limit", "cursor", "def", "after_key", "cut_key"],
    "query.route params",
  );
  const maxTaint = optEnum(params, "max_taint", ["clean", "untrusted"] as const, { label: "query.route max_taint" });
  const minCommitSeq = optInt(params, "min_commit_seq", { label: "query.route min_commit_seq", min: 0 });
  const limit = optInt(params, "limit", { label: "query.route limit", min: 1 });
  const cursor = optStr(params, "cursor", { label: "query.route cursor" });
  const afterKey = optStr(params, "after_key", { label: "query.route after_key" });
  const cutKey = optStr(params, "cut_key", { label: "query.route cut_key" });
  const def = resolvedViewSpecOfJcsCore(params["def"]);
  return {
    provider: reqNonEmptyStr(params, "provider", { label: "query.route provider" }),
    view: reqNonEmptyStr(params, "view", { label: "query.route view" }),
    scope_key: reqNonEmptyStr(params, "scope_key", { label: "query.route scope_key" }),
    params: reqObj(params, "params", { label: "query.route params" }),
    ...(maxTaint !== undefined ? { max_taint: maxTaint } : {}),
    ...(minCommitSeq !== undefined ? { min_commit_seq: minCommitSeq } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(def !== undefined ? { def } : {}),
    ...(afterKey !== undefined ? { after_key: afterKey } : {}),
    ...(cutKey !== undefined ? { cut_key: cutKey } : {}),
  };
};

export const QUERY_RESULT_SPEC: {
  readonly items: { readonly kind: "array"; readonly items: { readonly kind: "object" } };
  readonly pagination: {
    readonly kind: "struct";
    readonly fields: {
      readonly has_more: { readonly kind: "boolean" };
      readonly next_cursor: { readonly kind: "string"; readonly non_empty: true; readonly nullable: true };
    };
  };
  readonly view_sha256: { readonly kind: "string"; readonly optional: true; readonly non_empty: true };
  readonly result_sha256: { readonly kind: "string"; readonly optional: true; readonly non_empty: true };
  readonly read_epoch: { readonly kind: "int"; readonly min: 0 };
  readonly stale_snapshot: { readonly kind: "boolean"; readonly optional: true };
  readonly degraded: { readonly kind: "boolean"; readonly optional: true };
  readonly quarantined_count: { readonly kind: "int"; readonly optional: true; readonly min: 0 };
  readonly taint: { readonly kind: "enum"; readonly values: typeof TAINT_VALUES };
} = {
  items: { kind: "array", items: { kind: "object" } },
  pagination: {
    kind: "struct",
    fields: {
      has_more: { kind: "boolean" },
      next_cursor: { kind: "string", non_empty: true, nullable: true },
    },
  },
  view_sha256: { kind: "string", optional: true, non_empty: true },
  result_sha256: { kind: "string", optional: true, non_empty: true },
  read_epoch: { kind: "int", min: 0 },
  stale_snapshot: { kind: "boolean", optional: true },
  degraded: { kind: "boolean", optional: true },
  quarantined_count: { kind: "int", optional: true, min: 0 },
  taint: { kind: "enum", values: TAINT_VALUES },
} as const;

export const queryResultMetaCore = (
  result: Pick<QueryRouteResult, "read_epoch" | "stale_snapshot" | "degraded" | "quarantined_count">,
): Pick<QueryRouteResult, "read_epoch" | "stale_snapshot" | "degraded" | "quarantined_count"> => ({
  read_epoch: result.read_epoch,
  ...(result.stale_snapshot === true ? { stale_snapshot: true } : {}),
  ...(result.degraded === true ? { degraded: true } : {}),
  ...optField("quarantined_count", result.quarantined_count),
});

export const viewEnvelopeOfQueryResultCore = (result: QueryRouteResult, remedy: string): ViewEnvelope => {
  if (result.view_sha256 === undefined || result.result_sha256 === undefined)
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy, culprit: "engine", retryable: true });
  return {
    items: result.items,
    pagination: result.pagination,
    view_sha256: result.view_sha256,
    result_sha256: result.result_sha256,
    ...queryResultMetaCore(result),
    taint: result.taint,
  };
};

export function toPrefetchedViewsMap(
  prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
  sha256Hex: (text: string) => string,
  viewIds?: Readonly<Record<string, string>>,
): Readonly<Record<string, TurnViewData>> {
  if (prefetched === undefined) return Object.freeze({});
  return Object.freeze(
    fromEntries(
      objectEntries(prefetched).map(([slot, data]): readonly [string, TurnViewData] => [
        assertEntityId(slot, "prefetched view slot"),
        Object.freeze({
          items: data.items,
          result_sha256: sha256Hex(canonicalizeJcs({ items: data.items, pagination: { has_more: false, next_cursor: null } })),
          view_id: viewIds?.[slot] ?? slot,
          params: Object.freeze({}),
        }),
      ]),
    ),
  );
}

export function assertViewRowLimitCore(
  rawLimit: unknown,
  code: typeof DiagCode.E_VERIFY_SCENARIO | typeof DiagCode.E_CONTRACT_VIOLATION,
  remedy: string,
  culprit: "cell" | "caller",
): number {
  if (typeof rawLimit !== "number" || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > FROZEN_LIMITS.MAX_VIEW_ROWS)
    throw createCapcliError({
      code,
      remedy,
      culprit,
      ...(typeof rawLimit === "number" ? { measured: rawLimit } : {}),
      ceiling: FROZEN_LIMITS.MAX_VIEW_ROWS,
    });
  return rawLimit;
}
