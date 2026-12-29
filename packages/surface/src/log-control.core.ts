import { DiagCode, type JcsObject, assertClosedKeys, contractFail, createCapcliError, optInt, optStr, optStrArr } from "@capcli/protocol";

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

const assertLogMode = (verb: string, payload: JcsObject): void => {
  const mode = optStr(payload, "mode", { label: `${verb} payload mode` });
  if (mode === "history")
    throw createCapcliError({
      code: DiagCode.E_PERMISSION_DENIED,
      remedy: `${verb} mode history is not available on the control RPC; use mode state`,
      culprit: "caller",
    });
  if (mode !== undefined && mode !== "state") contractFail(`${verb} payload mode must be "state"`);
};

const parseCellTypes = (verb: string, payload: JcsObject): readonly string[] | undefined => {
  const cellTypes = optStrArr(payload, "cell_types", { label: `${verb} payload cell_types` });
  if (cellTypes !== undefined && (cellTypes.length === 0 || cellTypes.some((item) => item.length === 0)))
    contractFail(`${verb} payload cell_types must be a non-empty array of non-empty strings`);
  return cellTypes;
};

const parseMaxTaint = (verb: string, payload: JcsObject): "clean" | "untrusted" => {
  const raw = optStr(payload, "max_taint", { label: `${verb} payload max_taint` });
  if (raw !== undefined && raw !== "clean" && raw !== "untrusted") contractFail(`${verb} payload max_taint must be "clean" or "untrusted"`);
  return raw === "untrusted" ? "untrusted" : "clean";
};

const commonFields = (verb: string, payload: JcsObject): LogControlParams => {
  assertLogMode(verb, payload);
  const scopeKey = optStr(payload, "scope_key", { label: `${verb} payload scope_key`, nonEmpty: true });
  const cellTypes = parseCellTypes(verb, payload);
  return {
    ...(scopeKey !== undefined ? { scopeKey } : {}),
    ...(cellTypes !== undefined ? { cellTypes } : {}),
    limit: optInt(payload, "limit", { label: `${verb} payload limit`, min: 1, max: MAX_LOG_LIMIT }) ?? MAX_LOG_LIMIT,
    maxTaint: parseMaxTaint(verb, payload),
  };
};

export function parseLogSnapshotPayloadCore(payload: JcsObject): LogSnapshotControlParams {
  const verb = "log.snapshot";
  assertClosedKeys(payload, ["mode", "scope_key", "cell_types", "limit", "max_taint", "after_key"], `${verb} payload`, {
    style: "key-suggest",
  });
  const afterKey = optStr(payload, "after_key", { label: `${verb} payload after_key`, nonEmpty: true });
  return { ...commonFields(verb, payload), ...(afterKey !== undefined ? { afterKey } : {}) };
}

export function parseLogTailPayloadCore(payload: JcsObject): LogTailControlParams {
  const verb = "log.tail";
  assertClosedKeys(payload, ["mode", "scope_key", "cell_types", "limit", "max_taint", "after_seq"], `${verb} payload`, {
    style: "key-suggest",
  });
  return { ...commonFields(verb, payload), afterSeq: optInt(payload, "after_seq", { label: `${verb} payload after_seq`, min: 0 }) ?? 0 };
}
