import { concatBytes, decodeUtf8, readU32BeCore, utf8Bytes, writeU32BeCore } from "./bytes.core.js";
import { FROZEN_LIMITS } from "./constants.core.js";
import { assertClosedKeys, decodeStruct } from "./decode.core.js";
import { DiagCode, contractFail } from "./diagnostics.core.js";
import { decodeRpcErrorPayload } from "./errors.core.js";
import { decodeIpcRequest } from "./ipc-codec.core.js";
import { canonicalizeJcs, parseJcs } from "./jcs.core.js";
import type { IpcMethod, IpcRequestFrame, IpcResponseFrame } from "./protocol.types.js";
import { isJcsObject, pickOneOf } from "./record.core.js";
import type { JcsValue } from "./wire.types.js";

export const IPC_METHODS: readonly IpcMethod[] = Object.freeze([
  "log.snapshot",
  "log.tail",
  "outbox.claim",
  "outbox.complete",
  "outbox.authorize",
  "server.register",
  "query.route",
  "health",
  "repair",
  "vault.scan",
  "vault.secret_set",
  "vault.reload",
  "vault.check",
  "webhook.admit",
]);

export const STATE_EPOCH_SEMANTICS = "post_write_live_partition_epoch" as const;

const HEADER_BYTES = 4;

export function encodeIpcFrame(value: JcsValue): Uint8Array {
  const payload = utf8Bytes(canonicalizeJcs(value));
  if (payload.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) return contractFail(`ipc frame exceeds ${FROZEN_LIMITS.MAX_RPC_BYTES} bytes`);
  return concatBytes([writeU32BeCore(payload.byteLength), payload]);
}

export interface IpcFrameDecode {
  readonly value: JcsValue;
  readonly rest: Uint8Array;
}

export function decodeIpcFrame(bytes: Uint8Array): IpcFrameDecode | null {
  if (bytes.byteLength < HEADER_BYTES) return null;
  const length = readU32BeCore(bytes, 0);
  if (length > FROZEN_LIMITS.MAX_RPC_BYTES) return contractFail(`ipc frame length ${length} exceeds ${FROZEN_LIMITS.MAX_RPC_BYTES}`);
  if (bytes.byteLength < HEADER_BYTES + length) return null;
  const payload = bytes.subarray(HEADER_BYTES, HEADER_BYTES + length);
  let text: string;
  try {
    text = decodeUtf8(payload);
  } catch {
    return contractFail("ipc frame payload is not valid UTF-8");
  }
  return { value: parseJcs(text), rest: bytes.subarray(HEADER_BYTES + length) };
}

export interface IpcFramesDecode {
  readonly values: readonly JcsValue[];
  readonly rest: Uint8Array;
}

export function decodeIpcFrames(bytes: Uint8Array): IpcFramesDecode {
  const values: JcsValue[] = [];
  let rest = bytes;
  for (;;) {
    const decoded = decodeIpcFrame(rest);
    if (decoded === null) return { values: Object.freeze(values), rest };
    values.push(decoded.value);
    rest = decoded.rest;
  }
}

export function decodeIpcRequestFrame(value: unknown): IpcRequestFrame {
  if (!isJcsObject(value)) return contractFail("ipc request frame must be an object");
  assertClosedKeys(value, ["id", "method", "token", "params"], "ipc request frame");
  const head = decodeStruct(
    { id: value["id"], method: value["method"] },
    {
      id: { kind: "string", non_empty: true, label: "ipc request frame id" },
      method: { kind: "string", label: "method" },
    },
    { label: "ipc request frame" },
  );
  const { id } = head;
  const method = pickOneOf(IPC_METHODS, head.method);
  if (method === undefined) return contractFail(`unknown ipc method ${JSON.stringify(head.method)}`);
  const { token, params } = decodeStruct(
    { token: value["token"], params: value["params"] },
    {
      token: { kind: "string", optional: true, label: "token" },
      params: { kind: "object", label: "params" },
    },
    { label: "ipc request frame" },
  );
  decodeIpcRequest(method, params);
  return Object.freeze({ id, method, ...(token !== undefined ? { token } : {}), params });
}

export function decodeIpcResponseFrame(value: unknown): IpcResponseFrame {
  if (!isJcsObject(value)) return contractFail("ipc response frame must be an object");
  assertClosedKeys(value, ["id", "ok", "result", "error"], "ipc response frame");
  const { id, ok } = decodeStruct(
    { id: value["id"], ok: value["ok"] },
    { id: { kind: "string", non_empty: true, label: "ipc response frame id" }, ok: { kind: "boolean", label: "ok" } },
    { label: "ipc response frame" },
  );
  if (ok) {
    if (!Object.hasOwn(value, "result")) return contractFail("ipc response frame ok:true requires result");
    if (Object.hasOwn(value, "error")) return contractFail("ipc response frame ok:true must not carry error");
    return Object.freeze({ id, ok: true, result: value["result"] ?? null });
  }
  if (Object.hasOwn(value, "result")) return contractFail("ipc response frame ok:false must not carry result");
  const error = decodeRpcErrorPayload(value["error"], {
    label: "ipc response error",
    code: DiagCode.E_CONTRACT_VIOLATION,
    culprit: "caller",
  });
  return Object.freeze({ id, ok: false, error: Object.freeze(error) });
}
