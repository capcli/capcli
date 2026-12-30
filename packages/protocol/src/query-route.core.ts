import { assertClosedKeys, optEnum, optInt, optStr, reqNonEmptyStr, reqObj } from "./decode.core.js";
import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import type { ViewEnvelope } from "./engine.types.js";
import type { QueryRouteRequest, QueryRouteResult } from "./ipc.types.js";
import { resolvedViewSpecOfJcsCore } from "./view-def.core.js";
import type { JcsObject } from "./wire.types.js";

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

export const viewEnvelopeOfQueryResultCore = (result: QueryRouteResult, remedy: string): ViewEnvelope => {
  if (result.view_sha256 === undefined || result.result_sha256 === undefined)
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy, culprit: "engine", retryable: true });
  return {
    items: result.items,
    pagination: result.pagination,
    view_sha256: result.view_sha256,
    result_sha256: result.result_sha256,
    read_epoch: result.read_epoch,
    ...(result.stale_snapshot === true ? { stale_snapshot: true } : {}),
    ...(result.degraded === true ? { degraded: true } : {}),
    ...(result.quarantined_count !== undefined ? { quarantined_count: result.quarantined_count } : {}),
    taint: result.taint,
  };
};
