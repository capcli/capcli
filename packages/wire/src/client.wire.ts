import {
  type AdmissionEmitResult,
  type BundleSwapRequest,
  type BundleSwapResponse,
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  DiagCode,
  type HealthRequest,
  type IpcMethod,
  type IpcOutboxLease,
  type JcsObject,
  type JcsValue,
  type LogSnapshotRequest,
  type LogSnapshotResponse,
  type LogTailRequest,
  type LogTailResponse,
  type OutboxAuthorizeRequest,
  type OutboxAuthorizeResponse,
  type OutboxClaimRequest,
  type OutboxClaimResponse,
  type OutboxCompleteRequest,
  type OutboxCompleteResponse,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairRequest,
  type RepairResponse,
  type SchemaMetaMap,
  type ServerHealth,
  type ServerRegisterRequest,
  type ServerRegisterResponse,
  type VaultCheckRequest,
  type VaultCheckResponse,
  type VaultRef,
  type VaultReloadRequest,
  type VaultReloadResponse,
  type VaultScanRequest,
  type VaultScanResponse,
  type VaultSecretSetRequest,
  type VaultSecretSetResponse,
  type WebhookAdmitRequest,
  assertClosedKeys,
  assertStrictJcs,
  createCapcliError,
  decodeIpcFrame,
  decodeIpcResponseFrame,
  decodeServerHealthCore,
  encodeIpcFrame,
  findDiagnosticCode,
  isJcsObject,
  isVaultRef,
  objectEntries,
  optBool,
  optEnum,
  optInt,
  optStr,
  reqBool,
  reqEnum,
  reqInt,
  reqNonEmptyStr,
  reqObj,
  reqObjArr,
  reqStr,
  reqStrArr,
  stripUndefined,
  toJcsValue,
} from "@capcli/protocol";
import type { WireQuarantineSleep, WireServerHandle, WireTransport } from "@capcli/protocol";
import { encodeCursor, encodeQuarantineEntry, parseCursor } from "./cursor.core.js";
import { WireRpcError, handleWireFrame } from "./frame.wire.js";
import type { CursorState, QuarantineEntry, WireHandler } from "./wire.types.js";

export interface WireClient extends WireQuarantineSleep<QuarantineEntry> {
  readonly logSnapshot: (req: LogSnapshotRequest) => Promise<LogSnapshotResponse>;
  readonly logTail: (req: LogTailRequest) => Promise<LogTailResponse>;
  readonly outboxClaim: (req: OutboxClaimRequest) => Promise<OutboxClaimResponse>;
  readonly outboxComplete: (req: OutboxCompleteRequest) => Promise<OutboxCompleteResponse>;
  readonly outboxAuthorize: (req: OutboxAuthorizeRequest) => Promise<OutboxAuthorizeResponse>;
  readonly bundleSwap: (req: BundleSwapRequest) => Promise<BundleSwapResponse>;
  readonly serverRegister: (req: ServerRegisterRequest) => Promise<ServerRegisterResponse>;
  readonly queryRoute: (req: QueryRouteRequest) => Promise<QueryRouteResult>;
  readonly health: (req?: HealthRequest) => Promise<ServerHealth>;
  readonly repair: (req: RepairRequest) => Promise<RepairResponse>;
  readonly vaultScan: (req: VaultScanRequest) => Promise<VaultScanResponse>;
  readonly vaultSecretSet: (req: VaultSecretSetRequest) => Promise<VaultSecretSetResponse>;
  readonly vaultReload: (req: VaultReloadRequest) => Promise<VaultReloadResponse>;
  readonly vaultCheck: (req: VaultCheckRequest) => Promise<VaultCheckResponse>;
  readonly webhookAdmit: (req: WebhookAdmitRequest) => Promise<AdmissionEmitResult>;
  readonly loadCursor: () => Promise<CursorState | null>;
  readonly saveCursorAtomic: (state: CursorState) => Promise<void>;
}

const upstream = (remedy: string): never => {
  throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy, culprit: "engine" });
};

const closed = (raw: JcsObject, keys: readonly string[], label: string): void => {
  try {
    assertClosedKeys(raw, keys, label);
  } catch (err) {
    upstream(err instanceof Error ? err.message : `${label} has unknown keys`);
  }
};

const decodeVaultScan = (raw: JcsObject): VaultScanResponse => {
  closed(raw, ["leaked", "redacted", "confidence", "kind"], "vault.scan result");
  const leaked = reqBool(raw, "leaked", { label: "vault.scan leaked" });
  const redacted = optStr(raw, "redacted", { label: "vault.scan redacted" });
  const confidence = optEnum(raw, "confidence", ["high", "low"] as const, { label: "vault.scan confidence" });
  const kind = optStr(raw, "kind", { label: "vault.scan kind" });
  if (!leaked) {
    if (redacted !== undefined || confidence !== undefined || kind !== undefined)
      upstream("vault.scan leaked:false must not carry redacted/confidence/kind");
    return { leaked };
  }
  if (redacted === undefined || kind === undefined || kind.length === 0) upstream("vault.scan leaked:true requires redacted and kind");
  if (confidence === undefined) upstream("vault.scan leaked:true requires confidence high|low");
  return { leaked, redacted, confidence, kind };
};

const reqNullableStr = (raw: JcsObject, key: string, label: string): string | null => {
  if (!Object.hasOwn(raw, key)) return upstream(`${label} ${key} is required (string or null)`);
  const value = raw[key];
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0) return upstream(`${label} ${key} must be a non-empty string or null`);
  return value;
};

const reqNullableInt = (raw: JcsObject, key: string, label: string): number | null => {
  if (!Object.hasOwn(raw, key)) return upstream(`${label} ${key} is required (integer or null)`);
  if (raw[key] === null) return null;
  return reqInt(raw, key, { label: `${label} ${key}`, min: 0 });
};

const reqPresent = (raw: JcsObject, key: string, label: string): JcsValue => {
  if (!Object.hasOwn(raw, key)) return upstream(`${label} ${key} is required`);
  return raw[key] ?? null;
};

const decodeMeta = (raw: JcsObject): SchemaMetaMap | undefined => {
  if (raw["meta"] === undefined) return undefined;
  const meta = reqObj(raw, "meta", { label: "log entry meta" });
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of objectEntries(meta)) {
    if (typeof value !== "string" && typeof value !== "boolean" && typeof value !== "number")
      return upstream(`log entry meta.${key} must be string, number, or boolean`);
    out[key] = value;
  }
  return out;
};

const decodeRowEntry = (entry: JcsObject): ChangefeedRowEntry => {
  closed(
    entry,
    [
      "kind",
      "commit_seq",
      "seq",
      "state_epoch",
      "schema_ver",
      "cell_type",
      "partition_key",
      "scope_key",
      "taint",
      "deleted_at",
      "ctx_ts",
      "post_state",
      "meta",
    ],
    "log row entry",
  );
  if (entry["kind"] !== "row") upstream("log row entry kind must be row");
  const meta = decodeMeta(entry);
  return {
    kind: "row",
    commit_seq: reqInt(entry, "commit_seq", { label: "log row entry commit_seq", min: 0 }),
    seq: reqInt(entry, "seq", { label: "log row entry seq", min: 0 }),
    state_epoch: reqInt(entry, "state_epoch", { label: "log row entry state_epoch", min: 0 }),
    schema_ver: reqInt(entry, "schema_ver", { label: "log row entry schema_ver", min: 0 }),
    cell_type: reqNonEmptyStr(entry, "cell_type", { label: "log row entry cell_type" }),
    partition_key: reqStr(entry, "partition_key", { label: "log row entry partition_key" }),
    scope_key: reqNonEmptyStr(entry, "scope_key", { label: "log row entry scope_key" }),
    taint: reqEnum(entry, "taint", ["clean", "untrusted"] as const, { label: "log row entry taint" }),
    deleted_at: reqNullableInt(entry, "deleted_at", "log row entry"),
    ctx_ts: reqInt(entry, "ctx_ts", { label: "log row entry ctx_ts", min: 0 }),
    post_state: reqPresent(entry, "post_state", "log row entry"),
    ...(meta !== undefined ? { meta } : {}),
  };
};

const decodeBundleChanged = (entry: JcsObject): ChangefeedEntry => {
  closed(entry, ["kind", "commit_seq", "from_sha", "to_sha", "direction", "schema_hash"], "log bundle_changed entry");
  return {
    kind: "bundle_changed",
    commit_seq: reqInt(entry, "commit_seq", { label: "log bundle_changed entry commit_seq", min: 0 }),
    from_sha: reqNullableStr(entry, "from_sha", "log bundle_changed entry"),
    to_sha: reqNonEmptyStr(entry, "to_sha", { label: "log bundle_changed entry to_sha" }),
    direction: reqEnum(entry, "direction", ["forward", "rollback"] as const, { label: "log bundle_changed entry direction" }),
    schema_hash: reqNonEmptyStr(entry, "schema_hash", { label: "log bundle_changed entry schema_hash" }),
  };
};

const decodeChangefeedEntry = (entry: JcsObject): ChangefeedEntry => {
  if (entry["kind"] === "bundle_changed") return decodeBundleChanged(entry);
  if (entry["kind"] === "row") return decodeRowEntry(entry);
  return upstream(`log entry kind must be row or bundle_changed, got ${JSON.stringify(entry["kind"] ?? null)}`);
};

const decodeLease = (lease: JcsObject): IpcOutboxLease => {
  closed(
    lease,
    ["io_id", "signal_id", "resource_id", "op", "scope_key", "request", "reply_to", "idempotency_key", "attempts", "leased_until"],
    "outbox lease",
  );
  return {
    io_id: reqNonEmptyStr(lease, "io_id", { label: "outbox lease io_id" }),
    signal_id: reqNonEmptyStr(lease, "signal_id", { label: "outbox lease signal_id" }),
    resource_id: reqNonEmptyStr(lease, "resource_id", { label: "outbox lease resource_id" }),
    op: reqNonEmptyStr(lease, "op", { label: "outbox lease op" }),
    scope_key: reqNonEmptyStr(lease, "scope_key", { label: "outbox lease scope_key" }),
    request: reqPresent(lease, "request", "outbox lease"),
    reply_to: reqNonEmptyStr(lease, "reply_to", { label: "outbox lease reply_to" }),
    idempotency_key: reqNonEmptyStr(lease, "idempotency_key", { label: "outbox lease idempotency_key" }),
    attempts: reqInt(lease, "attempts", { label: "outbox lease attempts", min: 0 }),
    leased_until: reqInt(lease, "leased_until", { label: "outbox lease leased_until", min: 0 }),
  };
};

const decodeVaultRef = (raw: JcsObject, key: string, label: string): VaultRef => {
  const value = reqStr(raw, key, { label: `${label} ${key}` });
  if (!isVaultRef(value)) return upstream(`${label} ${key} must be a vault:// ref`);
  return value;
};

export function createWireClient(transport: WireTransport): WireClient {
  let nextId = 0;
  const call = async (method: IpcMethod, params: Readonly<Record<string, unknown>>): Promise<JcsObject> => {
    nextId += 1;
    const id = String(nextId);
    const frame = encodeIpcFrame({
      id,
      method,
      ...(transport.token !== undefined ? { token: transport.token } : {}),
      params: stripUndefined(params),
    });
    const raw = await transport.request(frame);
    const decoded = decodeIpcFrame(raw);
    if (decoded === null || decoded.rest.byteLength > 0)
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: "ipc transport returned a partial or multi-frame response",
        culprit: "engine",
      });
    const response = decodeIpcResponseFrame(decoded.value);
    if (response.id !== id)
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: `ipc response id ${response.id} does not match request id ${id}`,
        culprit: "engine",
      });
    if (!response.ok) throw new WireRpcError(response.error.code, response.error.message, response.error.retryable);
    const result = assertStrictJcs(response.result);
    if (!isJcsObject(result))
      throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `ipc ${method} result must be an object`, culprit: "engine" });
    return result;
  };
  return Object.freeze({
    logSnapshot: async (req: LogSnapshotRequest): Promise<LogSnapshotResponse> => {
      const raw = await call("log.snapshot", { ...req });
      closed(raw, ["entries", "snapshot_commit_seq", "bundle_sha", "has_more", "next_cursor"], "log.snapshot result");
      const hasMore = optBool(raw, "has_more", { label: "log.snapshot has_more" });
      const nextCursor = raw["next_cursor"] === undefined ? undefined : reqNullableStr(raw, "next_cursor", "log.snapshot result");
      if ((hasMore === undefined) !== (nextCursor === undefined))
        upstream("log.snapshot has_more and next_cursor must be supplied together");
      return {
        entries: reqObjArr(raw, "entries", { label: "log.snapshot entries" }).map(decodeRowEntry),
        snapshot_commit_seq: reqInt(raw, "snapshot_commit_seq", { label: "log.snapshot snapshot_commit_seq", min: 0 }),
        bundle_sha: reqNullableStr(raw, "bundle_sha", "log.snapshot result"),
        ...(hasMore !== undefined ? { has_more: hasMore, next_cursor: nextCursor } : {}),
      };
    },
    logTail: async (req: LogTailRequest): Promise<LogTailResponse> => {
      const raw = await call("log.tail", { ...req });
      closed(raw, ["entries", "high_water_commit_seq"], "log.tail result");
      return {
        entries: reqObjArr(raw, "entries", { label: "log.tail entries" }).map(decodeChangefeedEntry),
        high_water_commit_seq: reqInt(raw, "high_water_commit_seq", { label: "log.tail high_water_commit_seq", min: 0 }),
      };
    },
    outboxClaim: async (req: OutboxClaimRequest): Promise<OutboxClaimResponse> => {
      const raw = await call("outbox.claim", { ...req });
      closed(raw, ["leases"], "outbox.claim result");
      return { leases: reqObjArr(raw, "leases", { label: "outbox.claim leases" }).map(decodeLease) };
    },
    outboxComplete: async (req: OutboxCompleteRequest): Promise<OutboxCompleteResponse> => {
      const raw = await call("outbox.complete", { ...req });
      closed(raw, ["settled"], "outbox.complete result");
      return { settled: reqBool(raw, "settled", { label: "outbox.complete settled" }) };
    },
    outboxAuthorize: async (req: OutboxAuthorizeRequest): Promise<OutboxAuthorizeResponse> => {
      const raw = await call("outbox.authorize", { ...req });
      closed(raw, ["authorized", "error_code"], "outbox.authorize result");
      const authorized = reqBool(raw, "authorized", { label: "outbox.authorize authorized" });
      const errorCode = optStr(raw, "error_code", { label: "outbox.authorize error_code", nonEmpty: true });
      const diagnosticCode = errorCode === undefined ? undefined : findDiagnosticCode(errorCode);
      if (errorCode !== undefined && diagnosticCode === undefined)
        upstream(`ipc outbox.authorize error_code ${errorCode} is not a diagnostic code`);
      if (authorized && diagnosticCode !== undefined) upstream("ipc outbox.authorize authorized:true must not carry error_code");
      if (!authorized && diagnosticCode === undefined) upstream("ipc outbox.authorize authorized:false requires error_code");
      return { authorized, ...(diagnosticCode !== undefined ? { error_code: diagnosticCode } : {}) };
    },
    bundleSwap: async (req: BundleSwapRequest): Promise<BundleSwapResponse> => {
      const raw = await call("bundle.swap", { ...req });
      closed(raw, ["commit_seq", "from_sha", "to_sha", "direction", "schema_hash"], "bundle.swap result");
      return {
        commit_seq: reqInt(raw, "commit_seq", { label: "bundle.swap commit_seq", min: 0 }),
        from_sha: reqNullableStr(raw, "from_sha", "bundle.swap result"),
        to_sha: reqNonEmptyStr(raw, "to_sha", { label: "bundle.swap to_sha" }),
        direction: reqEnum(raw, "direction", ["forward", "rollback"] as const, { label: "bundle.swap direction" }),
        schema_hash: reqNonEmptyStr(raw, "schema_hash", { label: "bundle.swap schema_hash" }),
      };
    },
    serverRegister: async (req: ServerRegisterRequest): Promise<ServerRegisterResponse> => {
      const raw = await call("server.register", { ...req });
      closed(raw, ["registered", "commit_seq"], "server.register result");
      if (raw["registered"] !== true) upstream("server.register registered must be true");
      return { registered: true, commit_seq: reqInt(raw, "commit_seq", { label: "server.register commit_seq", min: 0 }) };
    },
    queryRoute: async (req: QueryRouteRequest): Promise<QueryRouteResult> => {
      const raw = await call("query.route", { ...req });
      closed(
        raw,
        ["items", "pagination", "view_sha256", "result_sha256", "read_epoch", "stale_snapshot", "degraded", "quarantined_count", "taint"],
        "query.route result",
      );
      const pagination = reqObj(raw, "pagination", { label: "query.route pagination" });
      closed(pagination, ["has_more", "next_cursor"], "query.route pagination");
      const viewSha = optStr(raw, "view_sha256", { label: "query.route view_sha256", nonEmpty: true });
      const resultSha = optStr(raw, "result_sha256", { label: "query.route result_sha256", nonEmpty: true });
      const stale = optBool(raw, "stale_snapshot", { label: "query.route stale_snapshot" });
      const degraded = optBool(raw, "degraded", { label: "query.route degraded" });
      const quarantined = optInt(raw, "quarantined_count", { label: "query.route quarantined_count", min: 0 });
      return {
        items: reqObjArr(raw, "items", { label: "query.route items" }),
        pagination: {
          has_more: reqBool(pagination, "has_more", { label: "query.route pagination has_more" }),
          next_cursor: reqNullableStr(pagination, "next_cursor", "query.route pagination"),
        },
        ...(viewSha !== undefined ? { view_sha256: viewSha } : {}),
        ...(resultSha !== undefined ? { result_sha256: resultSha } : {}),
        read_epoch: reqInt(raw, "read_epoch", { label: "query.route read_epoch", min: 0 }),
        ...(stale !== undefined ? { stale_snapshot: stale } : {}),
        ...(degraded !== undefined ? { degraded } : {}),
        ...(quarantined !== undefined ? { quarantined_count: quarantined } : {}),
        taint: reqEnum(raw, "taint", ["clean", "untrusted"] as const, { label: "query.route taint" }),
      };
    },
    health: async (req: HealthRequest = {}): Promise<ServerHealth> => decodeServerHealthCore(await call("health", { ...req })),
    repair: async (req: RepairRequest): Promise<RepairResponse> => {
      const raw = await call("repair", { ...req });
      closed(raw, ["rebuilt", "high_water_commit_seq", "quarantined_count"], "repair result");
      return {
        rebuilt: reqBool(raw, "rebuilt", { label: "repair rebuilt" }),
        high_water_commit_seq: reqInt(raw, "high_water_commit_seq", { label: "repair high_water_commit_seq", min: 0 }),
        quarantined_count: reqInt(raw, "quarantined_count", { label: "repair quarantined_count", min: 0 }),
      };
    },
    vaultScan: async (req: VaultScanRequest): Promise<VaultScanResponse> => decodeVaultScan(await call("vault.scan", { ...req })),
    vaultSecretSet: async (req: VaultSecretSetRequest): Promise<VaultSecretSetResponse> => {
      const raw = await call("vault.secret_set", { ...req });
      closed(raw, ["vault_ref", "set", "vault_backend", "source"], "vault.secret_set result");
      const vaultRef = decodeVaultRef(raw, "vault_ref", "vault.secret_set result");
      if (vaultRef !== req.vault_ref) upstream(`vault.secret_set vault_ref ${vaultRef} does not match request ${req.vault_ref}`);
      if (raw["set"] !== true) upstream("vault.secret_set set must be true");
      if (raw["source"] !== "vault_file") upstream("vault.secret_set source must be vault_file");
      return {
        vault_ref: vaultRef,
        set: true,
        vault_backend: reqEnum(raw, "vault_backend", ["plaintext", "aes256gcm"] as const, { label: "vault.secret_set vault_backend" }),
        source: "vault_file",
      };
    },
    vaultReload: async (req: VaultReloadRequest): Promise<VaultReloadResponse> => {
      const raw = await call("vault.reload", { ...req });
      closed(raw, ["reloaded_count", "vault_backend", "env_sourced_refs"], "vault.reload result");
      return {
        reloaded_count: reqInt(raw, "reloaded_count", { label: "vault.reload reloaded_count", min: 0 }),
        vault_backend: reqEnum(raw, "vault_backend", ["plaintext", "aes256gcm"] as const, { label: "vault.reload vault_backend" }),
        env_sourced_refs: reqStrArr(raw, "env_sourced_refs", { label: "vault.reload env_sourced_refs" }),
      };
    },
    vaultCheck: async (req: VaultCheckRequest): Promise<VaultCheckResponse> => {
      const raw = await call("vault.check", { ...req });
      closed(raw, ["ok", "checked_count"], "vault.check result");
      if (raw["ok"] !== true) upstream("vault.check ok must be true");
      const checked = reqInt(raw, "checked_count", { label: "vault.check checked_count", min: 0 });
      if (checked !== req.vault_refs.length)
        upstream(`vault.check checked_count ${checked} does not match ${req.vault_refs.length} requested refs`);
      return { ok: true, checked_count: checked };
    },
    webhookAdmit: async (req: WebhookAdmitRequest): Promise<AdmissionEmitResult> => {
      const raw = await call("webhook.admit", { ...req, payload: toJcsValue(req.payload) });
      closed(raw, ["signal_id", "corr_id", "state_modified", "deduplicated"], "webhook.admit result");
      return {
        signal_id: reqNonEmptyStr(raw, "signal_id", { label: "webhook.admit signal_id" }),
        corr_id: reqNonEmptyStr(raw, "corr_id", { label: "webhook.admit corr_id" }),
        state_modified: reqBool(raw, "state_modified", { label: "webhook.admit state_modified" }),
        deduplicated: reqBool(raw, "deduplicated", { label: "webhook.admit deduplicated" }),
      };
    },
    loadCursor: async (): Promise<CursorState | null> => parseCursor(await transport.loadCursor()),
    saveCursorAtomic: (state: CursorState): Promise<void> => transport.saveCursorAtomic(encodeCursor(state)),
    appendQuarantine: (entry: QuarantineEntry): Promise<void> => transport.appendQuarantine(encodeQuarantineEntry(entry)),
    countQuarantine: (): Promise<number> => transport.countQuarantine(),
    sleep: (ms: number): Promise<void> => transport.sleep(ms),
  });
}

export function createWireServer(transport: WireTransport, handler: WireHandler): Promise<WireServerHandle> {
  return transport.serve((frame) =>
    handleWireFrame(frame, handler, {
      ...(transport.token !== undefined ? { token: transport.token } : {}),
      ...(transport.compareToken !== undefined ? { compareToken: transport.compareToken } : {}),
    }),
  );
}
