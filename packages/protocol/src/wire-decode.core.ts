import { optStrCore, reqNonEmptyStrCore, reqNonNegIntCore, reqPlainObjCore, reqStrArrCore } from "./decode.core.js";
import { createCapcliErrorCore } from "./errors.core.js";
import { SHA256_HEX_RE } from "./patterns.types.js";
import { isPlainObjectCore } from "./primitives.core.js";
import type { JcsValue, PreconditionDecodeOpts, SignalPrecondition, ViewFenceSpec, ViewFenceWindow } from "./wire.types.js";

const wrapDecode = <T>(opts: PreconditionDecodeOpts | undefined, fn: () => T): T => {
  const code = opts?.code ?? "E_CONTRACT_VIOLATION";
  const culprit = opts?.culprit ?? "caller";
  try {
    return fn();
  } catch (err) {
    if (code === "E_CONTRACT_VIOLATION" && culprit === "caller") throw err;
    throw createCapcliErrorCore(code, err instanceof Error ? err.message : String(err), culprit);
  }
};

export function decodeViewFenceWindow(raw: JcsValue, label = "window", opts?: PreconditionDecodeOpts): ViewFenceWindow {
  return wrapDecode(opts, () => {
    if (!isPlainObjectCore(raw)) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${label} must be a plain object`);
    const key_cell = optStrCore(raw, "key_cell");
    const after_key = optStrCore(raw, "after_key");
    const cut_key = optStrCore(raw, "cut_key");
    const fields = raw["fields"] !== undefined ? reqStrArrCore(raw, "fields") : undefined;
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
    if (!isPlainObjectCore(raw)) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${label} must be a plain object`);
    const view_id = reqNonEmptyStrCore(raw, "view_id");
    const params = reqPlainObjCore(raw, "params");
    const sha = reqNonEmptyStrCore(raw, "expected_result_sha256");
    if (opts?.requireSha64 !== false && !SHA256_HEX_RE.test(sha)) {
      throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${label}.expected_result_sha256 must be 64-char lowercase hex`);
    }
    const window = raw["window"] !== undefined ? decodeViewFenceWindow(raw["window"], `${label}.window`) : undefined;
    return Object.freeze({ view_id, params, expected_result_sha256: sha, ...(window !== undefined ? { window } : {}) });
  });
}

export function decodePrecondition(raw: JcsValue, label = "precondition", opts?: PreconditionDecodeOpts): SignalPrecondition {
  return wrapDecode(opts, () => {
    if (!isPlainObjectCore(raw)) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${label} must be a plain object`);
    const expected_epoch = raw["expected_epoch"] !== undefined ? reqNonNegIntCore(raw, "expected_epoch") : undefined;
    const view_fence =
      raw["view_fence"] !== undefined && raw["view_fence"] !== null
        ? decodeViewFence(raw["view_fence"], `${label}.view_fence`, { requireSha64: opts?.requireSha64 })
        : undefined;
    return Object.freeze({
      ...(expected_epoch !== undefined ? { expected_epoch } : {}),
      ...(view_fence !== undefined ? { view_fence } : {}),
    });
  });
}
