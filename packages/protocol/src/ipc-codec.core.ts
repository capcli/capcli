import { concatBytes } from "./bytes.core.js";
import { assertClosedKeys, optIntField, optStr, reqBool, reqPlainObj, reqStr } from "./decode.core.js";
import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import type { IoExecutionResult, IoOutboxQuotaRecord } from "./engine.types.js";
import type { IpcMethod, IpcOutboxLease, IpcRequestFrame, IpcResponseFrame, OutboxCompleteRequest, ServerHealth } from "./ipc.types.js";
import { canonicalizeJcs, parseJcs } from "./jcs.core.js";
import { FROZEN_LIMITS } from "./limits.core.js";
import { isJcsObject, pickOneOf } from "./object.core.js";
import { decodeUtf8, utf8Bytes } from "./utf8.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

export const IPC_METHODS: readonly IpcMethod[] = Object.freeze([
  "log.snapshot",
  "log.tail",
  "outbox.claim",
  "outbox.complete",
  "bundle.swap",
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

export const IPC_REQUEST_KEYS: Readonly<Record<IpcMethod, readonly string[]>> = Object.freeze({
  "log.snapshot": Object.freeze(["cell_types", "scope_keys", "meta_tags", "mode"]),
  "log.tail": Object.freeze(["after_seq", "limit", "outcomes", "cell_types", "meta_tags", "scope_keys", "mode"]),
  "outbox.claim": Object.freeze(["resource_ids", "limit"]),
  "outbox.complete": Object.freeze(["io_id", "status", "http_status", "error_code", "next_deliver_at", "reply_payload"]),
  "bundle.swap": Object.freeze(["bundle_sha256", "direction", "schema_hash"]),
  "server.register": Object.freeze(["id", "kind", "views", "health"]),
  "query.route": Object.freeze([
    "provider",
    "view",
    "scope_key",
    "params",
    "max_taint",
    "min_commit_seq",
    "limit",
    "cursor",
    "def",
    "after_key",
    "cut_key",
  ]),
  health: Object.freeze(["server_id"]),
  repair: Object.freeze(["provider", "drop_poison"]),
  "vault.scan": Object.freeze(["text"]),
  "vault.secret_set": Object.freeze(["vault_ref", "secret"]),
  "vault.reload": Object.freeze(["vault_refs"]),
  "vault.check": Object.freeze(["vault_refs"]),
  "webhook.admit": Object.freeze(["resource_id", "target", "payload", "signal_id", "scope_key", "dedup_key", "now_ms"]),
});

const HEADER_BYTES = 4;

const codecFail = (message: string): never => {
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: message, culprit: "caller" });
};

export function encodeIpcFrame(value: JcsValue): Uint8Array {
  const payload = utf8Bytes(canonicalizeJcs(value));
  if (payload.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) return codecFail(`ipc frame exceeds ${FROZEN_LIMITS.MAX_RPC_BYTES} bytes`);
  const header = new Uint8Array(HEADER_BYTES);
  new DataView(header.buffer).setUint32(0, payload.byteLength, false);
  return concatBytes([header, payload]);
}

export interface IpcFrameDecode {
  readonly value: JcsValue;
  readonly rest: Uint8Array;
}

export function decodeIpcFrame(bytes: Uint8Array): IpcFrameDecode | null {
  if (bytes.byteLength < HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = view.getUint32(0, false);
  if (length > FROZEN_LIMITS.MAX_RPC_BYTES) return codecFail(`ipc frame length ${length} exceeds ${FROZEN_LIMITS.MAX_RPC_BYTES}`);
  if (bytes.byteLength < HEADER_BYTES + length) return null;
  const payload = bytes.subarray(HEADER_BYTES, HEADER_BYTES + length);
  let text: string;
  try {
    text = decodeUtf8(payload);
  } catch {
    return codecFail("ipc frame payload is not valid UTF-8");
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

export function assertIpcRequestParams(method: IpcMethod, params: JcsObject): void {
  assertClosedKeys(params, IPC_REQUEST_KEYS[method], `ipc ${method} params`);
}

export function decodeIpcRequestFrame(value: unknown): IpcRequestFrame {
  if (!isJcsObject(value)) return codecFail("ipc request frame must be an object");
  assertClosedKeys(value, ["id", "method", "token", "params"], "ipc request frame");
  const id = reqStr(value, "id");
  if (id.length === 0) return codecFail("ipc request frame id must be non-empty");
  const methodRaw = reqStr(value, "method");
  const method = pickOneOf(IPC_METHODS, methodRaw);
  if (method === undefined) return codecFail(`unknown ipc method ${JSON.stringify(methodRaw)}`);
  const token = optStr(value, "token");
  const params = reqPlainObj(value, "params");
  assertIpcRequestParams(method, params);
  return Object.freeze({ id, method, ...(token !== undefined ? { token } : {}), params });
}

export function decodeIpcResponseFrame(value: unknown): IpcResponseFrame {
  if (!isJcsObject(value)) return codecFail("ipc response frame must be an object");
  assertClosedKeys(value, ["id", "ok", "result", "error"], "ipc response frame");
  const id = reqStr(value, "id");
  if (id.length === 0) return codecFail("ipc response frame id must be non-empty");
  const ok = reqBool(value, "ok");
  if (ok) {
    if (!Object.hasOwn(value, "result")) return codecFail("ipc response frame ok:true requires result");
    if (Object.hasOwn(value, "error")) return codecFail("ipc response frame ok:true must not carry error");
    return Object.freeze({ id, ok: true, result: value["result"] ?? null });
  }
  if (Object.hasOwn(value, "result")) return codecFail("ipc response frame ok:false must not carry result");
  const error = reqPlainObj(value, "error");
  assertClosedKeys(error, ["code", "message", "retryable"], "ipc response error");
  const code = reqStr(error, "code");
  if (code.length === 0) return codecFail("ipc response error code must be non-empty");
  return Object.freeze({
    id,
    ok: false,
    error: Object.freeze({ code, message: reqStr(error, "message"), retryable: reqBool(error, "retryable") }),
  });
}

export const quotaRecordOfLeaseCore = (lease: IpcOutboxLease): IoOutboxQuotaRecord => ({
  row: {
    id: lease.io_id,
    signal_id: lease.signal_id,
    resource_id: lease.resource_id,
    op: lease.op,
    scope_key: lease.scope_key,
    req_json: canonicalizeJcs(lease.request),
    reply_to: lease.reply_to,
    idempotency_key: lease.idempotency_key,
    attempts: lease.attempts,
  },
  permitId: "",
  minCount: 0,
  monthCount: 0,
});

export const outboxCompleteRequestCore = (ioId: string, result: IoExecutionResult): OutboxCompleteRequest => ({
  io_id: ioId,
  status: result.status,
  ...(result.http_status !== undefined ? { http_status: result.http_status } : {}),
  ...(result.error_code !== undefined ? { error_code: result.error_code } : {}),
  ...(result.next_deliver_at !== undefined ? { next_deliver_at: result.next_deliver_at } : {}),
  ...(result.reply_payload !== undefined ? { reply_payload: result.reply_payload } : {}),
});

export const serverHealthOfRawCore = (id: string, raw: JcsObject): ServerHealth => {
  const lastExitCode = optIntField(raw, "last_exit_code", "server health last_exit_code", Number.MIN_SAFE_INTEGER);
  const lastCrashAt = optIntField(raw, "last_crash_at", "server health last_crash_at", 0);
  return {
    id,
    ok: raw["ok"] !== false,
    high_water_commit_seq: typeof raw["high_water_commit_seq"] === "number" ? raw["high_water_commit_seq"] : 0,
    ...(typeof raw["quarantined_count"] === "number" ? { quarantined_count: raw["quarantined_count"] } : {}),
    ...(raw["degraded"] === true ? { degraded: true } : {}),
    ...(raw["rebuilding"] === true ? { rebuilding: true } : {}),
    ...(lastExitCode !== undefined ? { last_exit_code: lastExitCode } : {}),
    ...(lastCrashAt !== undefined ? { last_crash_at: lastCrashAt } : {}),
  };
};
