import { concatBytes, readU32BeCore, writeU32BeCore } from "./bytes.core.js";
import {
  assertClosedKeys,
  optBool,
  optEnum,
  optField,
  optInt,
  optStr,
  reqBool,
  reqInt,
  reqNonEmptyStr,
  reqObj,
  reqStr,
} from "./decode.core.js";
import { contractFail } from "./diagnostics.core.js";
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
  "outbox.authorize",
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
  "log.snapshot": Object.freeze(["cell_types", "scope_keys", "meta_tags", "mode", "limit", "after_key", "max_taint"]),
  "log.tail": Object.freeze(["after_seq", "limit", "outcomes", "cell_types", "meta_tags", "scope_keys", "mode", "max_taint"]),
  "outbox.claim": Object.freeze(["resource_ids", "limit"]),
  "outbox.complete": Object.freeze([
    "io_id",
    "attempts",
    "leased_until",
    "status",
    "http_status",
    "error_code",
    "next_deliver_at",
    "reply_payload",
  ]),
  "outbox.authorize": Object.freeze(["io_id"]),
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

export function assertIpcRequestParams(method: IpcMethod, params: JcsObject): void {
  assertClosedKeys(params, IPC_REQUEST_KEYS[method], `ipc ${method} params`);
}

export function decodeIpcRequestFrame(value: unknown): IpcRequestFrame {
  if (!isJcsObject(value)) return contractFail("ipc request frame must be an object");
  assertClosedKeys(value, ["id", "method", "token", "params"], "ipc request frame");
  const id = reqNonEmptyStr(value, "id", { label: "ipc request frame id" });
  const methodRaw = reqStr(value, "method");
  const method = pickOneOf(IPC_METHODS, methodRaw);
  if (method === undefined) return contractFail(`unknown ipc method ${JSON.stringify(methodRaw)}`);
  const token = optStr(value, "token");
  const params = reqObj(value, "params");
  assertIpcRequestParams(method, params);
  return Object.freeze({ id, method, ...(token !== undefined ? { token } : {}), params });
}

export function decodeIpcResponseFrame(value: unknown): IpcResponseFrame {
  if (!isJcsObject(value)) return contractFail("ipc response frame must be an object");
  assertClosedKeys(value, ["id", "ok", "result", "error"], "ipc response frame");
  const id = reqNonEmptyStr(value, "id", { label: "ipc response frame id" });
  const ok = reqBool(value, "ok");
  if (ok) {
    if (!Object.hasOwn(value, "result")) return contractFail("ipc response frame ok:true requires result");
    if (Object.hasOwn(value, "error")) return contractFail("ipc response frame ok:true must not carry error");
    return Object.freeze({ id, ok: true, result: value["result"] ?? null });
  }
  if (Object.hasOwn(value, "result")) return contractFail("ipc response frame ok:false must not carry result");
  const error = reqObj(value, "error");
  assertClosedKeys(error, ["code", "message", "retryable"], "ipc response error");
  const code = reqNonEmptyStr(error, "code", { label: "ipc response error code" });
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
    leased_until: lease.leased_until,
  },
  permitId: "",
  minCount: 0,
  monthCount: 0,
});

export interface OutboxGeneration {
  readonly attempts: number;
  readonly leased_until: number;
}

export const outboxCompleteRequestCore = (
  ioId: string,
  result: IoExecutionResult,
  generation: OutboxGeneration,
): OutboxCompleteRequest => ({
  io_id: ioId,
  attempts: generation.attempts,
  leased_until: generation.leased_until,
  status: result.status,
  ...(result.http_status !== undefined ? { http_status: result.http_status } : {}),
  ...(result.error_code !== undefined ? { error_code: result.error_code } : {}),
  ...(result.next_deliver_at !== undefined ? { next_deliver_at: result.next_deliver_at } : {}),
  ...(result.reply_payload !== undefined ? { reply_payload: result.reply_payload } : {}),
});

export const serverHealthOptionalsCore = (
  raw: JcsObject,
  labelled: boolean,
): Pick<ServerHealth, "lag_commit_seq" | "quarantined_count" | "degraded" | "rebuilding"> => {
  const intOpts = (key: string, min?: number) => ({
    ...(labelled ? { label: `server health ${key}` } : {}),
    ...(min === undefined ? {} : { min }),
  });
  const boolOpts = (key: string) => (labelled ? { label: `server health ${key}` } : {});
  return {
    ...optField("lag_commit_seq", optInt(raw, "lag_commit_seq", intOpts("lag_commit_seq", 0))),
    ...optField("quarantined_count", optInt(raw, "quarantined_count", intOpts("quarantined_count", 0))),
    ...optField("degraded", optBool(raw, "degraded", boolOpts("degraded"))),
    ...optField("rebuilding", optBool(raw, "rebuilding", boolOpts("rebuilding"))),
  };
};

export const decodeServerHealthCore = (raw: JcsObject): ServerHealth => {
  assertClosedKeys(
    raw,
    [
      "id",
      "status",
      "ok",
      "high_water_commit_seq",
      "lag_commit_seq",
      "quarantined_count",
      "degraded",
      "rebuilding",
      "last_exit_code",
      "last_crash_at",
    ],
    "server health",
  );
  const id = optStr(raw, "id", { label: "server health id", nonEmpty: true });
  const status = optEnum(raw, "status", ["up", "down", "degraded", "rebuilding"] as const, { label: "server health status" });
  const lastExitCode = optInt(raw, "last_exit_code", { label: "server health last_exit_code" });
  const lastCrashAt = optInt(raw, "last_crash_at", { label: "server health last_crash_at", min: 0 });
  return {
    ...optField("id", id),
    ...optField("status", status),
    ok: reqBool(raw, "ok", { label: "server health ok" }),
    high_water_commit_seq: reqInt(raw, "high_water_commit_seq", { label: "server health high_water_commit_seq", min: 0 }),
    ...serverHealthOptionalsCore(raw, true),
    ...optField("last_exit_code", lastExitCode),
    ...optField("last_crash_at", lastCrashAt),
  };
};

export const serverHealthOfRawCore = (id: string, raw: JcsObject): ServerHealth => {
  const health = decodeServerHealthCore(raw);
  if (health.id !== undefined && health.id !== id) return contractFail(`server health id ${health.id} does not match ${id}`);
  return { ...health, id };
};
