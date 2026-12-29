import { optStr, reqNonEmptyStr, reqNonNegInt, reqObj, reqStrArr } from "./decode.core.js";
import { contractFail, createCapcliError } from "./diagnostics.core.js";
import { SHA256_HEX_RE } from "./ids.core.js";
import { isJcsObject } from "./object.core.js";
import type { JcsObject, JcsValue, PreconditionDecodeOpts, SignalPrecondition, ViewFenceSpec, ViewFenceWindow } from "./wire.types.js";

const wrapDecode = <T>(opts: PreconditionDecodeOpts | undefined, fn: () => T): T => {
  const code = opts?.code ?? "E_CONTRACT_VIOLATION";
  const culprit = opts?.culprit ?? "caller";
  try {
    return fn();
  } catch (err) {
    if (code === "E_CONTRACT_VIOLATION" && culprit === "caller") throw err;
    throw createCapcliError({ code, remedy: err instanceof Error ? err.message : String(err), culprit });
  }
};

const reqPlainObject = (raw: JcsValue, label: string): JcsObject =>
  isJcsObject(raw) ? raw : contractFail(`${label} must be a plain object`);

export function decodeViewFenceWindow(raw: JcsValue, label = "window", opts?: PreconditionDecodeOpts): ViewFenceWindow {
  return wrapDecode(opts, () => {
    const obj = reqPlainObject(raw, label);
    const key_cell = optStr(obj, "key_cell");
    const after_key = optStr(obj, "after_key");
    const cut_key = optStr(obj, "cut_key");
    const fields = obj["fields"] !== undefined ? reqStrArr(obj, "fields") : undefined;
    return Object.freeze({
      ...(key_cell !== undefined ? { key_cell } : {}),
      ...(after_key !== undefined ? { after_key } : {}),
      ...(cut_key !== undefined ? { cut_key } : {}),
      ...(fields !== undefined ? { fields } : {}),
    });
  });
}

export function decodeViewFence(raw: JcsValue, label = "view_fence", opts?: PreconditionDecodeOpts): ViewFenceSpec {
  return wrapDecode(opts, () => {
    const obj = reqPlainObject(raw, label);
    const view_id = reqNonEmptyStr(obj, "view_id");
    const params = reqObj(obj, "params");
    const sha = reqNonEmptyStr(obj, "expected_result_sha256");
    if (opts?.requireSha64 !== false && !SHA256_HEX_RE.test(sha)) {
      contractFail(`${label}.expected_result_sha256 must be 64-char lowercase hex`);
    }
    const window = obj["window"] !== undefined ? decodeViewFenceWindow(obj["window"], `${label}.window`) : undefined;
    return Object.freeze({ view_id, params, expected_result_sha256: sha, ...(window !== undefined ? { window } : {}) });
  });
}

export function decodePrecondition(raw: JcsValue, label = "precondition", opts?: PreconditionDecodeOpts): SignalPrecondition {
  return wrapDecode(opts, () => {
    const obj = reqPlainObject(raw, label);
    const expected_epoch = obj["expected_epoch"] !== undefined ? reqNonNegInt(obj, "expected_epoch") : undefined;
    const view_fence =
      obj["view_fence"] !== undefined && obj["view_fence"] !== null
        ? decodeViewFence(obj["view_fence"], `${label}.view_fence`, { requireSha64: opts?.requireSha64 })
        : undefined;
    return Object.freeze({
      ...(expected_epoch !== undefined ? { expected_epoch } : {}),
      ...(view_fence !== undefined ? { view_fence } : {}),
    });
  });
}
