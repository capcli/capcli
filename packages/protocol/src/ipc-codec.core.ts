import { TAINT_VALUES, isVaultRef } from "./constants.core.js";
import { assertClosedKeys, decodeStruct, optField } from "./decode.core.js";
import type { DecodeFail } from "./decode.core.js";
import { contractFail } from "./diagnostics.core.js";
import type { IoExecutionResult, IoOutboxQuotaRecord, IoReply } from "./engine.types.js";
import { findDiagnosticCode } from "./errors.core.js";
import type { ChangefeedEntry, ChangefeedRowEntry, IpcMethod, IpcOutboxLease, IpcRequestMap } from "./ipc.types.js";
import type { IpcResponseMap, OutboxCompleteRequest, OutboxGeneration, ServerHealth } from "./ipc.types.js";
import { canonicalizeJcs } from "./jcs.core.js";
import { isArrayOf, isJcsObject } from "./record.core.js";
import { decodeSchemaMetaMapCore } from "./schema.core.js";
import type { VaultRef } from "./system.types.js";
import { QUERY_RESULT_SPEC, queryRouteRequestOfParamsCore } from "./view.core.js";
import type { DiagnosticCode, JcsObject, JcsValue } from "./wire.types.js";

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
  permit_id: "",
  min_count: 0,
  month_count: 0,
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

export const IO_REQUEST_SPEC = {
  resource_id: { kind: "string", non_empty: true },
  op: { kind: "string", non_empty: true },
  request: { kind: "jcs" },
  reply_to: { kind: "string", non_empty: true },
} as const;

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
  const head = decodeStruct(
    { id: raw["id"], status: raw["status"], ok: raw["ok"], high_water_commit_seq: raw["high_water_commit_seq"] },
    {
      id: { kind: "string", optional: true, non_empty: true },
      status: { kind: "enum", values: ["up", "down", "degraded", "rebuilding"] as const },
      ok: { kind: "boolean" },
      high_water_commit_seq: { kind: "int", min: 0 },
    },
    { label: "server health" },
  );
  const { id, status, ok, high_water_commit_seq } = head;
  if (status === "down") {
    if (ok) return contractFail("server health status down requires ok:false");
    const flags = decodeStruct(
      { degraded: raw["degraded"], rebuilding: raw["rebuilding"] },
      { degraded: { kind: "boolean", optional: true }, rebuilding: { kind: "boolean", optional: true } },
      { label: "server health" },
    );
    if (flags.degraded === false) return contractFail("server health status down requires degraded:true when present");
    if (flags.rebuilding === true) return contractFail("server health status down requires rebuilding:false when present");
    const tail = decodeStruct(
      {
        lag_commit_seq: raw["lag_commit_seq"],
        quarantined_count: raw["quarantined_count"],
        last_exit_code: raw["last_exit_code"],
        last_crash_at: raw["last_crash_at"],
      },
      {
        lag_commit_seq: { kind: "int", optional: true, min: 0 },
        quarantined_count: { kind: "int", optional: true, min: 0 },
        last_exit_code: { kind: "int", optional: true },
        last_crash_at: { kind: "int", optional: true, min: 0 },
      },
      { label: "server health" },
    );
    return {
      ...optField("id", id),
      status,
      ok: false,
      high_water_commit_seq,
      ...optField("lag_commit_seq", tail.lag_commit_seq),
      ...optField("quarantined_count", tail.quarantined_count),
      ...(flags.degraded === true ? { degraded: true as const } : {}),
      ...(flags.rebuilding === false ? { rebuilding: false as const } : {}),
      ...optField("last_exit_code", tail.last_exit_code),
      ...optField("last_crash_at", tail.last_crash_at),
    };
  }
  if (raw["last_exit_code"] !== undefined || raw["last_crash_at"] !== undefined)
    return contractFail("server health last_exit_code/last_crash_at are only valid on status down");
  const liveFields = decodeStruct(
    {
      lag_commit_seq: raw["lag_commit_seq"],
      quarantined_count: raw["quarantined_count"],
      degraded: raw["degraded"],
      rebuilding: raw["rebuilding"],
    },
    {
      lag_commit_seq: { kind: "int", min: 0 },
      quarantined_count: { kind: "int", min: 0 },
      degraded: { kind: "boolean" },
      rebuilding: { kind: "boolean" },
    },
    { label: "server health" },
  );
  const live = { ...optField("id", id), ok, high_water_commit_seq, ...liveFields };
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
  const obj = decodeStruct(
    value,
    {
      http_status: { kind: "int", optional: true, min: 100, max: 599 },
      io_id: { kind: "string", optional: true, non_empty: true },
      ok: { kind: "boolean" },
      data: { kind: "jcs", optional: true },
      error_code: { kind: "jcs", optional: true },
    },
    { label },
  );
  const meta = { ...optField("http_status", obj.http_status), ...optField("io_id", obj.io_id) };
  if (obj.ok) {
    if (!Object.hasOwn(value, "data")) return fail(`${label} ok:true requires data`);
    if (value["error_code"] !== undefined) return fail(`${label} ok:true must not carry error_code`);
    return { ok: true, data: value["data"] ?? null, ...meta };
  }
  if (Object.hasOwn(value, "data")) return fail(`${label} ok:false must not carry data`);
  if (typeof obj.error_code !== "string" || obj.error_code.length === 0)
    return contractFail(`${label} error_code must be a non-empty string`);
  return { ok: false, error_code: obj.error_code, ...meta };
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

const BUNDLE_CHANGED_SPEC = {
  commit_seq: { kind: "int", min: 0 },
  from_sha: { kind: "string", non_empty: true, nullable: true },
  to_sha: { kind: "string", non_empty: true },
  direction: { kind: "enum", values: ["forward", "rollback"] },
  schema_hash: { kind: "string", non_empty: true },
} as const;

export const decodeChangefeedRowEntry = (entry: JcsValue, label: string, fail: DecodeFail): ChangefeedRowEntry =>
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

export const decodeChangefeedEntry = (entry: JcsValue, label: string, fail: DecodeFail): ChangefeedEntry => {
  if (isJcsObject(entry) && entry["kind"] === "row") return decodeChangefeedRowEntry(entry, label, fail);
  if (isJcsObject(entry) && entry["kind"] === "bundle_changed")
    return decodeStruct(entry, { kind: { kind: "enum", values: ["bundle_changed"] }, ...BUNDLE_CHANGED_SPEC }, { label, fail });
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
        entries: { kind: "array", items: { kind: "custom", decode: decodeChangefeedRowEntry } },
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
                  ...IO_REQUEST_SPEC,
                  scope_key: { kind: "string", non_empty: true },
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
