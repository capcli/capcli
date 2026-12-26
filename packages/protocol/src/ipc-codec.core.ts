import { concatBytes } from "./bytes.core.js";
import { assertClosedKeys, optStr, reqBool, reqPlainObj, reqStr } from "./decode.core.js";
import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import type { IoExecutionResult, IoOutboxQuotaRecord } from "./engine.types.js";
import type {
  IpcMethod,
  IpcOutboxLease,
  IpcRequestFrame,
  IpcResponseFrame,
  OutboxCompleteRequest,
  QueryRouteRequest,
  ServerHealth,
} from "./ipc.types.js";
import { canonicalizeJcs, parseJcs } from "./jcs.core.js";
import { FROZEN_LIMITS } from "./limits.core.js";
import { isJcsObject, pickOneOf } from "./object.core.js";
import { decodeUtf8, utf8Bytes } from "./utf8.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

/**
 * Length-prefixed JSON framing for the capability IPC: a 4-byte big-endian
 * payload length followed by canonical JCS bytes. Pure and deterministic;
 * sockets and pipes live in runtime adapters, transport composition in
 * `@capcli/wire`.
 */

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
  "webhook.admit",
]);

/** Closed param key sets per method; unknown keys are a contract violation. */
export const IPC_REQUEST_KEYS: Readonly<Record<IpcMethod, readonly string[]>> = Object.freeze({
  "log.snapshot": Object.freeze(["cell_types", "scope_keys", "meta_tags", "mode"]),
  "log.tail": Object.freeze(["after_seq", "limit", "outcomes", "cell_types", "meta_tags", "scope_keys", "mode"]),
  "outbox.claim": Object.freeze(["resource_ids", "limit"]),
  "outbox.complete": Object.freeze(["io_id", "status", "http_status", "error_code", "next_deliver_at", "reply_payload"]),
  "bundle.swap": Object.freeze(["bundle_sha256", "direction", "schema_hash"]),
  "server.register": Object.freeze(["id", "kind", "views", "health"]),
  "query.route": Object.freeze(["provider", "view", "scope_key", "params", "max_taint", "min_commit_seq", "limit", "cursor"]),
  health: Object.freeze(["server_id"]),
  repair: Object.freeze(["provider", "drop_poison"]),
  "vault.scan": Object.freeze(["text"]),
  "vault.secret_set": Object.freeze(["vault_ref", "secret"]),
  "vault.reload": Object.freeze(["vault_refs"]),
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

/** Decode one frame; `null` means the buffer holds only a partial frame. */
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

/** Decode every complete frame in `bytes`, keeping any partial tail in `rest`. */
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

/** Lease -> io quota record (permit/quota fields are kernel-side only). */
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

/** Io execution result -> outbox.complete settle request. */
export const outboxCompleteRequestCore = (ioId: string, result: IoExecutionResult): OutboxCompleteRequest => ({
  io_id: ioId,
  status: result.status,
  ...(result.http_status !== undefined ? { http_status: result.http_status } : {}),
  ...(result.error_code !== undefined ? { error_code: result.error_code } : {}),
  ...(result.next_deliver_at !== undefined ? { next_deliver_at: result.next_deliver_at } : {}),
  ...(result.reply_payload !== undefined ? { reply_payload: result.reply_payload } : {}),
});

/** Peer health result object -> typed ServerHealth (status derived by caller). */
export const serverHealthOfRawCore = (id: string, raw: JcsObject): ServerHealth => ({
  id,
  ok: raw["ok"] !== false,
  high_water_commit_seq: typeof raw["high_water_commit_seq"] === "number" ? raw["high_water_commit_seq"] : 0,
  ...(typeof raw["quarantined_count"] === "number" ? { quarantined_count: raw["quarantined_count"] } : {}),
  ...(raw["degraded"] === true ? { degraded: true } : {}),
  ...(raw["rebuilding"] === true ? { rebuilding: true } : {}),
});

const optNumParam = (params: JcsObject, key: string, strict = false): number | undefined => {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (strict)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `query.route ${key} must be a finite number`,
      culprit: "caller",
    });
  return undefined;
};

/**
 * query.route params -> request. Strict mode (view peer) validates types;
 * lenient mode (kernel bus) defaults missing fields.
 */
const queryStrParam = (params: JcsObject, key: string, strict: boolean): string => {
  if (strict) return reqStr(params, key);
  return typeof params[key] === "string" ? params[key] : "";
};

const queryCursorParam = (params: JcsObject, strict: boolean): string | undefined => {
  if (strict) return optStr(params, "cursor");
  return typeof params["cursor"] === "string" ? params["cursor"] : undefined;
};

const queryMaxTaintParam = (params: JcsObject, strict: boolean): "clean" | "untrusted" | undefined => {
  const raw = strict ? optStr(params, "max_taint") : params["max_taint"];
  if (strict && raw !== undefined && raw !== "clean" && raw !== "untrusted")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "query.route max_taint must be clean or untrusted",
      culprit: "caller",
    });
  return raw === "clean" || raw === "untrusted" ? raw : undefined;
};

export const queryRouteRequestOfParamsCore = (params: JcsObject, strict: boolean): QueryRouteRequest => {
  const queryParams = params["params"];
  if (strict && !isJcsObject(queryParams))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "query.route params must be an object", culprit: "caller" });
  const maxTaint = queryMaxTaintParam(params, strict);
  const minCommitSeq = optNumParam(params, "min_commit_seq", strict);
  const limit = optNumParam(params, "limit", strict);
  const cursor = queryCursorParam(params, strict);
  return {
    provider: queryStrParam(params, "provider", strict),
    view: queryStrParam(params, "view", strict),
    scope_key: queryStrParam(params, "scope_key", strict),
    params: isJcsObject(queryParams) ? queryParams : {},
    ...(maxTaint !== undefined ? { max_taint: maxTaint } : {}),
    ...(minCommitSeq !== undefined ? { min_commit_seq: minCommitSeq } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  };
};
