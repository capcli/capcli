import { assertClosedKeys, optField, optStr, reqNonEmptyStr, reqNonNegInt, reqObj, reqStrArr } from "./decode.core.js";
import { DiagCode, contractFail, createCapcliError, errorMessageOfCore } from "./diagnostics.core.js";
import { SHA256_HEX_RE } from "./ids.core.js";
import { isJcsObject } from "./object.core.js";
import type { IoReply } from "./resource.types.js";
import type {
  DiagnosticCode,
  JcsObject,
  JcsValue,
  PreconditionDecodeOpts,
  SignalPrecondition,
  ViewFenceSpec,
  ViewFenceWindow,
} from "./wire.types.js";

const wrapDecode = <T>(opts: PreconditionDecodeOpts | undefined, fn: () => T): T => {
  const code = opts?.code ?? "E_CONTRACT_VIOLATION";
  const culprit = opts?.culprit ?? "caller";
  try {
    return fn();
  } catch (err) {
    if (code === "E_CONTRACT_VIOLATION" && culprit === "caller") throw err;
    throw createCapcliError({ code, remedy: errorMessageOfCore(err), culprit });
  }
};

const reqPlainObject = (raw: JcsValue, label: string): JcsObject =>
  isJcsObject(raw) ? raw : contractFail(`${label} must be a plain object`);

const decodeClosedObject = <T>(
  raw: JcsValue,
  label: string,
  keys: readonly string[],
  opts: PreconditionDecodeOpts | undefined,
  decode: (obj: JcsObject) => T,
): T =>
  wrapDecode(opts, () => {
    const obj = reqPlainObject(raw, label);
    assertClosedKeys(obj, keys, label);
    return decode(obj);
  });

export function decodeViewFenceWindow(raw: JcsValue, label = "window", opts?: PreconditionDecodeOpts): ViewFenceWindow {
  return decodeClosedObject(raw, label, ["key_cell", "after_key", "cut_key", "fields"], opts, (obj) => {
    const key_cell = optStr(obj, "key_cell");
    const after_key = optStr(obj, "after_key");
    const cut_key = optStr(obj, "cut_key");
    const fields = obj["fields"] !== undefined ? reqStrArr(obj, "fields") : undefined;
    return Object.freeze({
      ...optField("key_cell", key_cell),
      ...optField("after_key", after_key),
      ...optField("cut_key", cut_key),
      ...optField("fields", fields),
    });
  });
}

export function decodeViewFence(raw: JcsValue, label = "view_fence", opts?: PreconditionDecodeOpts): ViewFenceSpec {
  return decodeClosedObject(raw, label, ["view_id", "params", "expected_result_sha256", "window"], opts, (obj) => {
    const view_id = reqNonEmptyStr(obj, "view_id");
    const params = reqObj(obj, "params");
    const sha = reqNonEmptyStr(obj, "expected_result_sha256");
    if (opts?.requireSha64 !== false && !SHA256_HEX_RE.test(sha)) {
      contractFail(`${label}.expected_result_sha256 must be 64-char lowercase hex`);
    }
    const window = obj["window"] !== undefined ? decodeViewFenceWindow(obj["window"], `${label}.window`) : undefined;
    return Object.freeze({ view_id, params, expected_result_sha256: sha, ...optField("window", window) });
  });
}

export function decodePrecondition(raw: JcsValue, label = "precondition", opts?: PreconditionDecodeOpts): SignalPrecondition {
  return decodeClosedObject(raw, label, ["expected_epoch", "view_fence"], opts, (obj) => {
    const expected_epoch = obj["expected_epoch"] !== undefined ? reqNonNegInt(obj, "expected_epoch") : undefined;
    const view_fence =
      obj["view_fence"] !== undefined
        ? decodeViewFence(obj["view_fence"], `${label}.view_fence`, { requireSha64: opts?.requireSha64 })
        : undefined;
    return Object.freeze({ ...optField("expected_epoch", expected_epoch), ...optField("view_fence", view_fence) });
  });
}

export function normalizeIoReplyCore(
  ok: boolean,
  data?: JcsValue,
  errorCode?: DiagnosticCode,
  httpStatus?: number,
  ioId?: string,
): IoReply {
  const meta = {
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    ...(ioId !== undefined ? { io_id: ioId } : {}),
  };
  return ok
    ? { ok: true, data: data === undefined ? null : data, ...meta }
    : { ok: false, error_code: errorCode ?? DiagCode.E_IO_UPSTREAM, ...meta };
}
