import { concatBytes, readU32BeCore, writeU32BeCore } from "./bytes.core.js";
import {
  type DecodeFail,
  assertClosedKeys,
  decodeStruct,
  optBool,
  optField,
  optInt,
  optStr,
  reqBool,
  reqEnum,
  reqInt,
  reqNonEmptyStr,
  reqObj,
  reqStr,
} from "./decode.core.js";
import { DiagCode, contractFail } from "./diagnostics.core.js";
import type { IoExecutionResult, IoOutboxQuotaRecord } from "./engine.types.js";
import { TAINT_VALUES } from "./enums.core.js";
import { decodeRpcErrorPayload, findDiagnosticCode } from "./errors.core.js";
import { isVaultRef } from "./ids.core.js";
import type {
  ChangefeedEntry,
  ChangefeedRowEntry,
  IpcMethod,
  IpcOutboxLease,
  IpcRequestFrame,
  IpcRequestMap,
  IpcResponseFrame,
  IpcResponseMap,
  OutboxCompleteRequest,
  OutboxGeneration,
  ServerHealth,
} from "./ipc.types.js";
import { canonicalizeJcs, parseJcs } from "./jcs.core.js";
import { FROZEN_LIMITS } from "./limits.core.js";
import { isArrayOf, isJcsObject, pickOneOf } from "./object.core.js";
import { QUERY_RESULT_SPEC, queryRouteRequestOfParamsCore } from "./query-route.core.js";
import type { IoReply, VaultRef } from "./resource.types.js";
import { decodeSchemaMetaMapCore } from "./schema-decode.core.js";
import { decodeUtf8, utf8Bytes } from "./utf8.core.js";
import type { DiagnosticCode, JcsObject, JcsValue } from "./wire.types.js";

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

const HEALTH_KEYS: readonly string[] = Object.freeze([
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
]);

export const decodeServerHealthCore = (raw: JcsObject): ServerHealth => {
  assertClosedKeys(raw, HEALTH_KEYS, "server health");
  const id = optStr(raw, "id", { label: "server health id", nonEmpty: true });
  const status = reqEnum(raw, "status", ["up", "down", "degraded", "rebuilding"] as const, { label: "server health status" });
  const ok = reqBool(raw, "ok", { label: "server health ok" });
  const highWater = reqInt(raw, "high_water_commit_seq", { label: "server health high_water_commit_seq", min: 0 });
  if (status === "down") {
    if (ok) return contractFail("server health status down requires ok:false");
    const degraded = optBool(raw, "degraded", { label: "server health degraded" });
    const rebuilding = optBool(raw, "rebuilding", { label: "server health rebuilding" });
    if (degraded === false) return contractFail("server health status down requires degraded:true when present");
    if (rebuilding === true) return contractFail("server health status down requires rebuilding:false when present");
    return {
      ...optField("id", id),
      status,
      ok: false,
      high_water_commit_seq: highWater,
      ...optField("lag_commit_seq", optInt(raw, "lag_commit_seq", { label: "server health lag_commit_seq", min: 0 })),
      ...optField("quarantined_count", optInt(raw, "quarantined_count", { label: "server health quarantined_count", min: 0 })),
      ...(degraded === true ? { degraded: true as const } : {}),
      ...(rebuilding === false ? { rebuilding: false as const } : {}),
      ...optField("last_exit_code", optInt(raw, "last_exit_code", { label: "server health last_exit_code" })),
      ...optField("last_crash_at", optInt(raw, "last_crash_at", { label: "server health last_crash_at", min: 0 })),
    };
  }
  if (raw["last_exit_code"] !== undefined || raw["last_crash_at"] !== undefined)
    return contractFail("server health last_exit_code/last_crash_at are only valid on status down");
  const live = {
    ...optField("id", id),
    ok,
    high_water_commit_seq: highWater,
    lag_commit_seq: reqInt(raw, "lag_commit_seq", { label: "server health lag_commit_seq", min: 0 }),
    quarantined_count: reqInt(raw, "quarantined_count", { label: "server health quarantined_count", min: 0 }),
    degraded: reqBool(raw, "degraded", { label: "server health degraded" }),
    rebuilding: reqBool(raw, "rebuilding", { label: "server health rebuilding" }),
  };
  if (status === "up") {
    if (!live.ok || live.degraded || live.rebuilding)
      return contractFail("server health status up requires ok:true, degraded:false, rebuilding:false");
    return { ...live, status, ok: true, degraded: false, rebuilding: false };
  }
  if (status === "degraded") {
    if (!live.degraded || live.rebuilding) return contractFail("server health status degraded requires degraded:true, rebuilding:false");
    return { ...live, status, degraded: true, rebuilding: false };
  }
  if (!live.rebuilding) return contractFail("server health status rebuilding requires rebuilding:true");
  return { ...live, status, rebuilding: true };
};

export const serverHealthOfRawCore = (id: string, raw: JcsObject): ServerHealth => {
  const health = decodeServerHealthCore(raw);
  if (health.id !== undefined && health.id !== id) return contractFail(`server health id ${health.id} does not match ${id}`);
  return { ...health, id };
};

const trueOf = (value: JcsValue, label: string, fail: DecodeFail): true => (value === true ? true : fail(`${label} must be true`));

const vaultRefOf = (value: JcsValue, label: string, fail: DecodeFail): VaultRef =>
  typeof value === "string" && isVaultRef(value) ? value : fail(`${label} must be a vault:// ref`);

const vaultRefsOf = (value: JcsValue, label: string, fail: DecodeFail): readonly VaultRef[] => {
  if (!isArrayOf(value)) return fail(`${label} must be an array of vault:// refs`);
  return value.map((item, index) => vaultRefOf(item, `${label}[${index}]`, fail));
};

const diagnosticCodeOf = (value: JcsValue, label: string, fail: DecodeFail): DiagnosticCode => {
  const code = typeof value === "string" ? findDiagnosticCode(value) : undefined;
  return code ?? fail(`${label} must be a diagnostic code`);
};

const healthOf = (value: JcsValue, label: string, fail: DecodeFail): ServerHealth =>
  isJcsObject(value) ? decodeServerHealthCore(value) : fail(`${label} must be an object`);

const ioReplyOf = (value: JcsValue, label: string, fail: DecodeFail): IoReply => {
  if (!isJcsObject(value)) return fail(`${label} must be an object`);
  assertClosedKeys(value, ["ok", "data", "error_code", "http_status", "io_id"], label);
  const httpStatus = optInt(value, "http_status", { label: `${label} http_status`, min: 100, max: 599 });
  const ioId = optStr(value, "io_id", { label: `${label} io_id`, nonEmpty: true });
  const meta = { ...optField("http_status", httpStatus), ...optField("io_id", ioId) };
  if (value["ok"] === true) {
    if (!Object.hasOwn(value, "data")) return fail(`${label} ok:true requires data`);
    if (value["error_code"] !== undefined) return fail(`${label} ok:true must not carry error_code`);
    return { ok: true, data: value["data"] ?? null, ...meta };
  }
  if (value["ok"] !== false) return fail(`${label} ok must be a boolean`);
  if (Object.hasOwn(value, "data")) return fail(`${label} ok:false must not carry data`);
  return { ok: false, error_code: reqNonEmptyStr(value, "error_code", { label: `${label} error_code` }), ...meta };
};

const LOG_FILTER_SPEC = {
  cell_types: { kind: "array", optional: true, items: { kind: "string", non_empty: true } },
  scope_keys: { kind: "array", optional: true, items: { kind: "string", non_empty: true } },
  meta_tags: {
    kind: "custom",
    optional: true,
    decode: (value: JcsValue, label: string, fail: DecodeFail) => decodeSchemaMetaMapCore(value, label, fail),
  },
  mode: { kind: "enum", values: ["state", "history"] },
  max_taint: { kind: "enum", optional: true, values: TAINT_VALUES },
} as const;

const JOURNAL_OUTCOME_VALUES = [
  "committed",
  "denied",
  "cell_fault",
  "engine_fault",
  "cancelled",
  "cancelled_revoked",
  "dlq",
  "expired",
  "ambiguous",
] as const;

const BUNDLE_DIRECTION_SCHEMA_SPEC = {
  direction: { kind: "enum", values: ["forward", "rollback"] },
  schema_hash: { kind: "string", non_empty: true },
} as const;

const BUNDLE_SWAP_SPEC = {
  commit_seq: { kind: "int", min: 0 },
  from_sha: { kind: "string", non_empty: true, nullable: true },
  to_sha: { kind: "string", non_empty: true },
  ...BUNDLE_DIRECTION_SCHEMA_SPEC,
} as const;

const decodeRowEntry = (entry: JcsValue, label: string, fail: DecodeFail): ChangefeedRowEntry =>
  decodeStruct(
    entry,
    {
      kind: { kind: "enum", values: ["row"] },
      commit_seq: { kind: "int", min: 0 },
      seq: { kind: "int", min: 0 },
      state_epoch: { kind: "int", min: 0 },
      schema_ver: { kind: "int", min: 0 },
      cell_type: { kind: "string", non_empty: true },
      partition_key: { kind: "string" },
      scope_key: { kind: "string", non_empty: true },
      taint: { kind: "enum", values: TAINT_VALUES },
      deleted_at: { kind: "int", min: 0, nullable: true },
      ctx_ts: { kind: "int", min: 0 },
      post_state: { kind: "jcs", nullable: true },
      meta: {
        kind: "custom",
        optional: true,
        decode: (value: JcsValue, metaLabel: string, metaFail: DecodeFail) => decodeSchemaMetaMapCore(value, metaLabel, metaFail),
      },
    },
    { label, fail },
  );

const decodeChangefeedEntry = (entry: JcsValue, label: string, fail: DecodeFail): ChangefeedEntry => {
  if (isJcsObject(entry) && entry["kind"] === "row") return decodeRowEntry(entry, label, fail);
  if (isJcsObject(entry) && entry["kind"] === "bundle_changed")
    return decodeStruct(entry, { kind: { kind: "enum", values: ["bundle_changed"] }, ...BUNDLE_SWAP_SPEC }, { label, fail });
  return fail(`${label} kind must be row or bundle_changed`);
};

type IpcDecoders<TMap extends Readonly<Record<IpcMethod, unknown>>> = { readonly [M in IpcMethod]: (raw: JcsObject) => TMap[M] };
type IpcRequestDecoders = IpcDecoders<IpcRequestMap>;
type IpcResponseDecoders = IpcDecoders<IpcResponseMap>;

const IPC_REQUEST_DECODERS: IpcRequestDecoders = {
  "log.snapshot": (params) =>
    decodeStruct(
      params,
      { ...LOG_FILTER_SPEC, limit: { kind: "int", optional: true, min: 1 }, after_key: { kind: "string", optional: true } },
      { label: "log.snapshot params" },
    ),
  "log.tail": (params) =>
    decodeStruct(
      params,
      {
        ...LOG_FILTER_SPEC,
        after_seq: { kind: "int", min: 0 },
        limit: { kind: "int", min: 1 },
        outcomes: { kind: "array", optional: true, items: { kind: "enum", values: JOURNAL_OUTCOME_VALUES } },
      },
      { label: "log.tail params" },
    ),
  "outbox.claim": (params) =>
    decodeStruct(
      params,
      {
        resource_ids: { kind: "array", items: { kind: "string", non_empty: true } },
        limit: { kind: "int", min: 1 },
      },
      { label: "outbox.claim params" },
    ),
  "outbox.complete": (params) =>
    decodeStruct(
      params,
      {
        io_id: { kind: "string", non_empty: true },
        attempts: { kind: "int", min: 1 },
        leased_until: { kind: "int", min: 1 },
        status: { kind: "enum", values: ["done", "retry", "ambiguous", "failed"] },
        http_status: { kind: "int", optional: true, min: 100, max: 599 },
        error_code: { kind: "custom", optional: true, decode: diagnosticCodeOf },
        next_deliver_at: { kind: "int", optional: true, min: 0 },
        reply_payload: { kind: "custom", optional: true, decode: ioReplyOf },
      },
      { label: "outbox.complete params" },
    ),
  "outbox.authorize": (params) =>
    decodeStruct(params, { io_id: { kind: "string", non_empty: true } }, { label: "outbox.authorize params" }),
  "bundle.swap": (params) =>
    decodeStruct(
      params,
      {
        bundle_sha256: { kind: "string", non_empty: true },
        ...BUNDLE_DIRECTION_SCHEMA_SPEC,
      },
      { label: "bundle.swap params" },
    ),
  "server.register": (params) =>
    decodeStruct(
      params,
      {
        id: { kind: "string", non_empty: true },
        kind: { kind: "enum", values: ["view", "sink", "io", "sql_view"] },
        views: { kind: "array", optional: true, items: { kind: "string", non_empty: true } },
        health: { kind: "custom", optional: true, decode: healthOf },
      },
      { label: "server.register params" },
    ),
  "query.route": (params) => queryRouteRequestOfParamsCore(params),
  health: (params) => decodeStruct(params, { server_id: { kind: "string", optional: true, non_empty: true } }, { label: "health params" }),
  repair: (params) =>
    decodeStruct(
      params,
      { provider: { kind: "string", non_empty: true }, drop_poison: { kind: "boolean", optional: true } },
      { label: "repair params" },
    ),
  "vault.scan": (params) => decodeStruct(params, { text: { kind: "string" } }, { label: "vault.scan params" }),
  "vault.secret_set": (params) =>
    decodeStruct(
      params,
      { vault_ref: { kind: "custom", decode: vaultRefOf }, secret: { kind: "string" } },
      { label: "vault.secret_set params" },
    ),
  "vault.reload": (params) =>
    decodeStruct(params, { vault_refs: { kind: "custom", decode: vaultRefsOf } }, { label: "vault.reload params" }),
  "vault.check": (params) => decodeStruct(params, { vault_refs: { kind: "custom", decode: vaultRefsOf } }, { label: "vault.check params" }),
  "webhook.admit": (params) =>
    decodeStruct(
      params,
      {
        resource_id: { kind: "string", non_empty: true },
        target: { kind: "string", non_empty: true },
        payload: { kind: "jcs" },
        signal_id: { kind: "string", non_empty: true },
        scope_key: { kind: "string", non_empty: true },
        dedup_key: { kind: "string", optional: true },
        now_ms: { kind: "int", min: 0 },
      },
      { label: "webhook.admit params" },
    ),
} satisfies Record<IpcMethod, (params: JcsObject) => unknown>;

const IPC_RESPONSE_DECODERS: IpcResponseDecoders = {
  "log.snapshot": (raw) => {
    const spec = decodeStruct(
      raw,
      {
        entries: { kind: "array", items: { kind: "custom", decode: decodeRowEntry } },
        snapshot_commit_seq: { kind: "int", min: 0 },
        bundle_sha: { kind: "string", non_empty: true, nullable: true },
        has_more: { kind: "boolean", optional: true },
        next_cursor: { kind: "string", non_empty: true, optional: true, nullable: true },
      },
      { label: "log.snapshot result" },
    );
    if ((spec.has_more === undefined) !== (spec.next_cursor === undefined))
      return contractFail("log.snapshot has_more and next_cursor must be supplied together");
    return spec;
  },
  "log.tail": (raw) =>
    decodeStruct(
      raw,
      {
        entries: { kind: "array", items: { kind: "custom", decode: decodeChangefeedEntry } },
        high_water_commit_seq: { kind: "int", min: 0 },
      },
      { label: "log.tail result" },
    ),
  "outbox.claim": (raw) =>
    decodeStruct(
      raw,
      {
        leases: {
          kind: "array",
          items: {
            kind: "custom",
            decode: (lease: JcsValue, label: string, fail: DecodeFail): IpcOutboxLease =>
              decodeStruct(
                lease,
                {
                  io_id: { kind: "string", non_empty: true },
                  signal_id: { kind: "string", non_empty: true },
                  resource_id: { kind: "string", non_empty: true },
                  op: { kind: "string", non_empty: true },
                  scope_key: { kind: "string", non_empty: true },
                  request: { kind: "jcs" },
                  reply_to: { kind: "string", non_empty: true },
                  idempotency_key: { kind: "string", non_empty: true },
                  attempts: { kind: "int", min: 0 },
                  leased_until: { kind: "int", min: 0 },
                },
                { label, fail },
              ),
          },
        },
      },
      { label: "outbox.claim result" },
    ),
  "outbox.complete": (raw) => decodeStruct(raw, { settled: { kind: "boolean" } }, { label: "outbox.complete result" }),
  "outbox.authorize": (raw) => {
    const spec = decodeStruct(
      raw,
      {
        authorized: { kind: "boolean" },
        error_code: { kind: "custom", optional: true, decode: diagnosticCodeOf },
      },
      { label: "outbox.authorize result" },
    );
    if (spec.authorized && spec.error_code !== undefined) return contractFail("outbox.authorize authorized:true must not carry error_code");
    if (!spec.authorized && spec.error_code === undefined) return contractFail("outbox.authorize authorized:false requires error_code");
    return spec;
  },
  "bundle.swap": (raw) => decodeStruct(raw, BUNDLE_SWAP_SPEC, { label: "bundle.swap result" }),
  "server.register": (raw) =>
    decodeStruct(
      raw,
      { registered: { kind: "custom", decode: trueOf }, commit_seq: { kind: "int", min: 0 } },
      { label: "server.register result" },
    ),
  "query.route": (raw) => decodeStruct(raw, QUERY_RESULT_SPEC, { label: "query.route result" }),
  health: (raw) => decodeServerHealthCore(raw),
  repair: (raw) =>
    decodeStruct(
      raw,
      {
        rebuilt: { kind: "boolean" },
        high_water_commit_seq: { kind: "int", min: 0 },
        quarantined_count: { kind: "int", min: 0 },
      },
      { label: "repair result" },
    ),
  "vault.scan": (raw) => {
    const spec = decodeStruct(
      raw,
      {
        leaked: { kind: "boolean" },
        redacted: { kind: "string", optional: true },
        confidence: { kind: "enum", optional: true, values: ["high", "low"] },
        kind: { kind: "string", optional: true, non_empty: true },
      },
      { label: "vault.scan result" },
    );
    if (!spec.leaked) {
      if (spec.redacted !== undefined || spec.confidence !== undefined || spec.kind !== undefined)
        return contractFail("vault.scan leaked:false must not carry redacted/confidence/kind");
      return { leaked: spec.leaked };
    }
    if (spec.redacted === undefined || spec.confidence === undefined || spec.kind === undefined)
      return contractFail("vault.scan leaked:true requires redacted, confidence, and kind");
    return { leaked: spec.leaked, redacted: spec.redacted, confidence: spec.confidence, kind: spec.kind };
  },
  "vault.secret_set": (raw) =>
    decodeStruct(
      raw,
      {
        vault_ref: { kind: "custom", decode: vaultRefOf },
        set: { kind: "custom", decode: trueOf },
        vault_backend: { kind: "enum", values: ["plaintext", "aes256gcm"] },
        source: { kind: "enum", values: ["vault_file"] },
      },
      { label: "vault.secret_set result" },
    ),
  "vault.reload": (raw) =>
    decodeStruct(
      raw,
      {
        reloaded_count: { kind: "int", min: 0 },
        vault_backend: { kind: "enum", values: ["plaintext", "aes256gcm"] },
        env_sourced_refs: { kind: "array", items: { kind: "string" } },
      },
      { label: "vault.reload result" },
    ),
  "vault.check": (raw) =>
    decodeStruct(raw, { ok: { kind: "custom", decode: trueOf }, checked_count: { kind: "int", min: 0 } }, { label: "vault.check result" }),
  "webhook.admit": (raw) =>
    decodeStruct(
      raw,
      {
        signal_id: { kind: "string", non_empty: true },
        corr_id: { kind: "string", non_empty: true },
        state_modified: { kind: "boolean" },
        deduplicated: { kind: "boolean" },
      },
      { label: "webhook.admit result" },
    ),
} satisfies Record<IpcMethod, (raw: JcsObject) => unknown>;

const decodeIpcWith = <M extends IpcMethod, TMap extends Readonly<Record<IpcMethod, unknown>>>(
  decoders: IpcDecoders<TMap>,
  method: M,
  raw: JcsValue,
  label: string,
): TMap[M] => {
  if (!Object.hasOwn(decoders, method)) return contractFail(`unknown ipc method ${JSON.stringify(method)}`);
  if (!isJcsObject(raw)) return contractFail(`ipc ${method} ${label} must be an object`);
  return decoders[method](raw);
};

export function decodeIpcRequest<M extends IpcMethod>(method: M, params: JcsObject): IpcRequestMap[M] {
  return decodeIpcWith(IPC_REQUEST_DECODERS, method, params, "params");
}

export function decodeIpcResponse<M extends IpcMethod>(method: M, raw: JcsValue): IpcResponseMap[M] {
  return decodeIpcWith(IPC_RESPONSE_DECODERS, method, raw, "result");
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
  decodeIpcRequest(method, params);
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
  const error = decodeRpcErrorPayload(value["error"], {
    label: "ipc response error",
    code: DiagCode.E_CONTRACT_VIOLATION,
    culprit: "caller",
  });
  return Object.freeze({ id, ok: false, error: Object.freeze(error) });
}
