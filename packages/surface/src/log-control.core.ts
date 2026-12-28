import { DiagCode, type JcsObject, createCapcliError, isArrayOf } from "@capcli/protocol";

interface LogControlParams {
  readonly scopeKey?: string | undefined;
  readonly cellTypes?: readonly string[] | undefined;
  readonly limit: number;
  readonly maxTaint: "clean" | "untrusted";
}

interface LogSnapshotControlParams extends LogControlParams {
  readonly afterKey?: string | undefined;
}

interface LogTailControlParams extends LogControlParams {
  readonly afterSeq: number;
}

const MAX_LOG_LIMIT = 200;

function contractError(remedy: string): never {
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy, culprit: "caller" });
}

const scopeKeyField = (verb: string, payload: JcsObject): string | undefined => {
  const value = payload["scope_key"];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) contractError(`${verb} payload scope_key must be a non-empty string`);
  return value;
};

const cellTypesField = (verb: string, payload: JcsObject): readonly string[] | undefined => {
  const value = payload["cell_types"];
  if (value === undefined) return undefined;
  if (!isArrayOf(value) || value.length === 0 || !value.every((item): item is string => typeof item === "string" && item.length > 0))
    contractError(`${verb} payload cell_types must be a non-empty array of non-empty strings`);
  return value;
};

const modeField = (verb: string, payload: JcsObject): void => {
  const value = payload["mode"];
  if (value === undefined || value === "state") return;
  if (value === "history")
    throw createCapcliError({
      code: DiagCode.E_PERMISSION_DENIED,
      remedy: `${verb} mode history is not available on the control RPC; use mode state`,
      culprit: "caller",
    });
  contractError(`${verb} payload mode must be "state"`);
};

const limitField = (verb: string, payload: JcsObject): number => {
  const value = payload["limit"];
  if (value === undefined) return MAX_LOG_LIMIT;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_LOG_LIMIT)
    contractError(`${verb} payload limit must be an integer 1..${MAX_LOG_LIMIT}`);
  return value;
};

const maxTaintField = (verb: string, payload: JcsObject): "clean" | "untrusted" => {
  const value = payload["max_taint"];
  if (value === undefined) return "clean";
  if (value !== "clean" && value !== "untrusted") contractError(`${verb} payload max_taint must be "clean" or "untrusted"`);
  return value;
};

const commonFields = (verb: string, payload: JcsObject): LogControlParams => {
  modeField(verb, payload);
  const scopeKey = scopeKeyField(verb, payload);
  const cellTypes = cellTypesField(verb, payload);
  return {
    ...(scopeKey !== undefined ? { scopeKey } : {}),
    ...(cellTypes !== undefined ? { cellTypes } : {}),
    limit: limitField(verb, payload),
    maxTaint: maxTaintField(verb, payload),
  };
};

export function parseLogSnapshotPayloadCore(payload: JcsObject): LogSnapshotControlParams {
  const verb = "log.snapshot";
  const afterKey = payload["after_key"];
  if (afterKey !== undefined && (typeof afterKey !== "string" || afterKey.length === 0))
    contractError(`${verb} payload after_key must be a non-empty string`);
  return { ...commonFields(verb, payload), ...(typeof afterKey === "string" ? { afterKey } : {}) };
}

export function parseLogTailPayloadCore(payload: JcsObject): LogTailControlParams {
  const verb = "log.tail";
  const afterSeq = payload["after_seq"];
  if (afterSeq !== undefined && (typeof afterSeq !== "number" || !Number.isInteger(afterSeq) || afterSeq < 0))
    contractError(`${verb} payload after_seq must be an integer >= 0`);
  return { ...commonFields(verb, payload), afterSeq: typeof afterSeq === "number" ? afterSeq : 0 };
}
