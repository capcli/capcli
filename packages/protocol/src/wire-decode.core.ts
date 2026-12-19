import { optStr, reqNonEmptyStr, reqNonNegInt, reqPlainObj, reqStrArr } from "./decode.core.js";
import { createCapcliError } from "./errors.core.js";
import { SHA256_HEX_RE, isPlainObject } from "./validators.core.js";
import type { Culprit, DiagnosticCode, JcsValue, SignalPrecondition, ViewFenceSpec, ViewFenceWindow } from "./wire.types.js";

export interface PreconditionDecodeOpts {
  readonly code?: DiagnosticCode | undefined;
  readonly culprit?: Culprit | undefined;
  readonly requireSha64?: boolean | undefined;
}

const wrapDecode = <T>(opts: PreconditionDecodeOpts | undefined, fn: () => T): T => {
  const code = opts?.code ?? "E_CONTRACT_VIOLATION";
  const culprit = opts?.culprit ?? "caller";
  try {
    return fn();
  } catch (err) {
    if (code === "E_CONTRACT_VIOLATION" && culprit === "caller") throw err;
    throw createCapcliError(code, err instanceof Error ? err.message : String(err), culprit);
  }
};

export function decodeViewFenceWindowCore(raw: JcsValue, label = "window", opts?: PreconditionDecodeOpts): ViewFenceWindow {
  return wrapDecode(opts, () => {
    if (!isPlainObject(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be a plain object`);
    const key_cell = optStr(raw, "key_cell");
    const after_key = optStr(raw, "after_key");
    const cut_key = optStr(raw, "cut_key");
    const fields = raw["fields"] !== undefined ? reqStrArr(raw, "fields") : undefined;
    return Object.freeze({
      ...(key_cell !== undefined ? { key_cell } : {}),
      ...(after_key !== undefined ? { after_key } : {}),
      ...(cut_key !== undefined ? { cut_key } : {}),
      ...(fields !== undefined ? { fields } : {}),
    });
  });
}

export function decodeViewFenceCore(raw: JcsValue, label = "view_fence", opts?: PreconditionDecodeOpts): ViewFenceSpec {
  return wrapDecode(opts, () => {
    if (!isPlainObject(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be a plain object`);
    const view_id = reqNonEmptyStr(raw, "view_id");
    const params = reqPlainObj(raw, "params");
    const sha = reqNonEmptyStr(raw, "expected_result_sha256");
    if (opts?.requireSha64 !== false && !SHA256_HEX_RE.test(sha)) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `${label}.expected_result_sha256 must be 64-char lowercase hex`);
    }
    const window = raw["window"] !== undefined ? decodeViewFenceWindowCore(raw["window"], `${label}.window`) : undefined;
    return Object.freeze({ view_id, params, expected_result_sha256: sha, ...(window !== undefined ? { window } : {}) });
  });
}

export function decodePreconditionCore(raw: JcsValue, label = "precondition", opts?: PreconditionDecodeOpts): SignalPrecondition {
  return wrapDecode(opts, () => {
    if (!isPlainObject(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be a plain object`);
    const expected_epoch = raw["expected_epoch"] !== undefined ? reqNonNegInt(raw, "expected_epoch") : undefined;
    const view_fence =
      raw["view_fence"] !== undefined && raw["view_fence"] !== null
        ? decodeViewFenceCore(raw["view_fence"], `${label}.view_fence`, { requireSha64: opts?.requireSha64 })
        : undefined;
    return Object.freeze({
      ...(expected_epoch !== undefined ? { expected_epoch } : {}),
      ...(view_fence !== undefined ? { view_fence } : {}),
    });
  });
}
