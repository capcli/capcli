import { optEnum, optNum, optStr, reqObj, reqStr } from "./decode.core.js";
import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import type { ViewEnvelope } from "./engine.types.js";
import type { QueryRouteRequest, QueryRouteResult } from "./ipc.types.js";
import { isJcsObject } from "./object.core.js";
import { resolvedViewSpecOfJcsCore } from "./view-def.core.js";
import type { JcsObject } from "./wire.types.js";

const optNumParam = (params: JcsObject, key: string, strict = false): number | undefined => {
  if (strict) return optNum(params, key, { label: `query.route ${key}` });
  const value = params[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};

const queryStrParam = (params: JcsObject, key: string, strict: boolean): string => {
  if (strict) return reqStr(params, key);
  return typeof params[key] === "string" ? params[key] : "";
};

const queryCursorParam = (params: JcsObject, strict: boolean): string | undefined => {
  if (strict) return optStr(params, "cursor");
  return typeof params["cursor"] === "string" ? params["cursor"] : undefined;
};

const queryMaxTaintParam = (params: JcsObject, strict: boolean): "clean" | "untrusted" | undefined => {
  if (strict) return optEnum(params, "max_taint", ["clean", "untrusted"] as const, { label: "query.route max_taint" });
  const raw = params["max_taint"];
  return raw === "clean" || raw === "untrusted" ? raw : undefined;
};

const optKeyParam = (params: JcsObject, key: string, strict: boolean): string | undefined => {
  if (strict) return optStr(params, key);
  const value = params[key];
  return typeof value === "string" ? value : undefined;
};

const queryRouteOptionals = (params: JcsObject, strict: boolean): Partial<QueryRouteRequest> => {
  const defRaw = params["def"];
  if (strict && defRaw !== undefined && !isJcsObject(defRaw))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "query.route def must be an object", culprit: "caller" });
  const maxTaint = queryMaxTaintParam(params, strict);
  const minCommitSeq = optNumParam(params, "min_commit_seq", strict);
  const limit = optNumParam(params, "limit", strict);
  const cursor = queryCursorParam(params, strict);
  const afterKey = optKeyParam(params, "after_key", strict);
  const cutKey = optKeyParam(params, "cut_key", strict);
  const def = resolvedViewSpecOfJcsCore(defRaw);
  return {
    ...(maxTaint !== undefined ? { max_taint: maxTaint } : {}),
    ...(minCommitSeq !== undefined ? { min_commit_seq: minCommitSeq } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(def !== undefined ? { def } : {}),
    ...(afterKey !== undefined ? { after_key: afterKey } : {}),
    ...(cutKey !== undefined ? { cut_key: cutKey } : {}),
  };
};

export const queryRouteRequestOfParamsCore = (params: JcsObject, strict: boolean): QueryRouteRequest => {
  const queryParams = strict ? reqObj(params, "params", { label: "query.route params" }) : params["params"];
  return {
    provider: queryStrParam(params, "provider", strict),
    view: queryStrParam(params, "view", strict),
    scope_key: queryStrParam(params, "scope_key", strict),
    params: isJcsObject(queryParams) ? queryParams : {},
    ...queryRouteOptionals(params, strict),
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
