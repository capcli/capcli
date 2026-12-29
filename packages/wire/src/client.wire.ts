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
  type ServerHealth,
  type ServerRegisterRequest,
  type ServerRegisterResponse,
  type VaultCheckRequest,
  type VaultCheckResponse,
  type VaultReloadRequest,
  type VaultReloadResponse,
  type VaultScanRequest,
  type VaultScanResponse,
  type VaultSecretSetRequest,
  type VaultSecretSetResponse,
  type WebhookAdmitRequest,
  assertStrictJcs,
  createCapcliError,
  decodeIpcFrame,
  decodeIpcResponseFrame,
  encodeIpcFrame,
  findDiagnosticCode,
  isJcsObject,
  optBool,
  optEnum,
  optNum,
  optObj,
  optStr,
  optStrArr,
  reqBool,
  reqObjArr,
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

const decodeRowEntry = (entry: JcsObject): ChangefeedRowEntry => ({
  ...entry,
  kind: "row",
  commit_seq: optNum(entry, "commit_seq") ?? 0,
  seq: optNum(entry, "seq") ?? 0,
  state_epoch: optNum(entry, "state_epoch") ?? 0,
  schema_ver: optNum(entry, "schema_ver") ?? 0,
  cell_type: optStr(entry, "cell_type") ?? "",
  partition_key: optStr(entry, "partition_key") ?? "",
  scope_key: optStr(entry, "scope_key") ?? "",
  taint: optEnum(entry, "taint", ["clean", "untrusted"] as const) ?? "clean",
  deleted_at: typeof entry["deleted_at"] === "number" ? entry["deleted_at"] : null,
  ctx_ts: optNum(entry, "ctx_ts") ?? 0,
  post_state: entry["post_state"] ?? null,
});

const decodeChangefeedEntry = (entry: JcsObject): ChangefeedEntry =>
  entry["kind"] === "bundle_changed"
    ? {
        ...entry,
        kind: "bundle_changed",
        commit_seq: optNum(entry, "commit_seq") ?? 0,
        from_sha: optStr(entry, "from_sha", { nullable: true }) ?? null,
        to_sha: optStr(entry, "to_sha") ?? "",
        direction: optEnum(entry, "direction", ["forward", "rollback"] as const) ?? "forward",
        schema_hash: optStr(entry, "schema_hash") ?? "",
      }
    : decodeRowEntry(entry);

const decodeEntries = <T>(raw: JcsObject, decode: (entry: JcsObject) => T): readonly T[] =>
  (raw["entries"] === undefined ? [] : reqObjArr(raw, "entries")).map(decode);

const decodeLease = (lease: JcsObject): IpcOutboxLease => ({
  ...lease,
  io_id: optStr(lease, "io_id") ?? "",
  signal_id: optStr(lease, "signal_id") ?? "",
  resource_id: optStr(lease, "resource_id") ?? "",
  op: optStr(lease, "op") ?? "",
  scope_key: optStr(lease, "scope_key") ?? "",
  request: lease["request"] ?? null,
  reply_to: optStr(lease, "reply_to") ?? "",
  idempotency_key: optStr(lease, "idempotency_key") ?? "",
  attempts: optNum(lease, "attempts") ?? 0,
  leased_until: optNum(lease, "leased_until") ?? 0,
});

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
      return {
        ...raw,
        entries: decodeEntries(raw, decodeRowEntry),
        snapshot_commit_seq: optNum(raw, "snapshot_commit_seq") ?? 0,
        bundle_sha: optStr(raw, "bundle_sha", { nullable: true }) ?? null,
      };
    },
    logTail: async (req: LogTailRequest): Promise<LogTailResponse> => {
      const raw = await call("log.tail", { ...req });
      return {
        ...raw,
        entries: decodeEntries(raw, decodeChangefeedEntry),
        high_water_commit_seq: optNum(raw, "high_water_commit_seq") ?? 0,
      };
    },
    outboxClaim: async (req: OutboxClaimRequest): Promise<OutboxClaimResponse> => {
      const raw = await call("outbox.claim", { ...req });
      return { ...raw, leases: (raw["leases"] === undefined ? [] : reqObjArr(raw, "leases")).map(decodeLease) };
    },
    outboxComplete: async (req: OutboxCompleteRequest): Promise<OutboxCompleteResponse> => {
      const raw = await call("outbox.complete", { ...req });
      return { ...raw, settled: optBool(raw, "settled") ?? false };
    },
    outboxAuthorize: async (req: OutboxAuthorizeRequest): Promise<OutboxAuthorizeResponse> => {
      const raw = await call("outbox.authorize", { ...req });
      const errorCode = optStr(raw, "error_code");
      const diagnosticCode = errorCode === undefined ? undefined : findDiagnosticCode(errorCode);
      if (errorCode !== undefined && diagnosticCode === undefined)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `ipc outbox.authorize error_code ${errorCode} is not a diagnostic code`,
          culprit: "engine",
        });
      return {
        ...raw,
        authorized: reqBool(raw, "authorized"),
        ...(diagnosticCode !== undefined ? { error_code: diagnosticCode } : {}),
      };
    },
    bundleSwap: async (req: BundleSwapRequest): Promise<BundleSwapResponse> => {
      const raw = await call("bundle.swap", { ...req });
      return {
        ...raw,
        commit_seq: optNum(raw, "commit_seq") ?? 0,
        from_sha: optStr(raw, "from_sha", { nullable: true }) ?? null,
        to_sha: optStr(raw, "to_sha") ?? "",
        direction: optEnum(raw, "direction", ["forward", "rollback"] as const) ?? "forward",
        schema_hash: optStr(raw, "schema_hash") ?? "",
      };
    },
    serverRegister: async (req: ServerRegisterRequest): Promise<ServerRegisterResponse> => {
      const raw = await call("server.register", { ...req });
      return { ...raw, registered: true, commit_seq: optNum(raw, "commit_seq") ?? 0 };
    },
    queryRoute: async (req: QueryRouteRequest): Promise<QueryRouteResult> => {
      const raw = await call("query.route", { ...req });
      const pagination = optObj(raw, "pagination") ?? {};
      return {
        ...raw,
        items: raw["items"] === undefined ? [] : reqObjArr(raw, "items"),
        pagination: {
          has_more: optBool(pagination, "has_more") ?? false,
          next_cursor: optStr(pagination, "next_cursor", { nullable: true }) ?? null,
        },
        read_epoch: optNum(raw, "read_epoch") ?? 0,
        taint: optEnum(raw, "taint", ["clean", "untrusted"] as const) ?? "clean",
      };
    },
    health: async (req: HealthRequest = {}): Promise<ServerHealth> => {
      const raw = await call("health", { ...req });
      return { ...raw, ok: optBool(raw, "ok") ?? false, high_water_commit_seq: optNum(raw, "high_water_commit_seq") ?? 0 };
    },
    repair: async (req: RepairRequest): Promise<RepairResponse> => {
      const raw = await call("repair", { ...req });
      return {
        ...raw,
        rebuilt: optBool(raw, "rebuilt") ?? false,
        high_water_commit_seq: optNum(raw, "high_water_commit_seq") ?? 0,
        quarantined_count: optNum(raw, "quarantined_count") ?? 0,
      };
    },
    vaultScan: async (req: VaultScanRequest): Promise<VaultScanResponse> => {
      const raw = await call("vault.scan", { ...req });
      const redacted = optStr(raw, "redacted");
      return {
        ...raw,
        leaked: optBool(raw, "leaked") ?? false,
        ...(redacted !== undefined ? { redacted } : {}),
      };
    },
    vaultSecretSet: async (req: VaultSecretSetRequest): Promise<VaultSecretSetResponse> => {
      const raw = await call("vault.secret_set", { ...req });
      return {
        ...raw,
        vault_ref: req.vault_ref,
        set: true,
        vault_backend: optEnum(raw, "vault_backend", ["plaintext", "aes256gcm"] as const) ?? "aes256gcm",
        source: "vault_file",
      };
    },
    vaultReload: async (req: VaultReloadRequest): Promise<VaultReloadResponse> => {
      const raw = await call("vault.reload", { ...req });
      return {
        ...raw,
        reloaded_count: optNum(raw, "reloaded_count") ?? 0,
        vault_backend: optEnum(raw, "vault_backend", ["plaintext", "aes256gcm"] as const) ?? "aes256gcm",
        env_sourced_refs: optStrArr(raw, "env_sourced_refs") ?? [],
      };
    },
    vaultCheck: async (req: VaultCheckRequest): Promise<VaultCheckResponse> => {
      const raw = await call("vault.check", { ...req });
      return { ...raw, ok: true, checked_count: optNum(raw, "checked_count") ?? 0 };
    },
    webhookAdmit: async (req: WebhookAdmitRequest): Promise<AdmissionEmitResult> => {
      const raw = await call("webhook.admit", { ...req, payload: toJcsValue(req.payload) });
      return {
        ...raw,
        signal_id: optStr(raw, "signal_id") ?? "",
        corr_id: optStr(raw, "corr_id") ?? "",
        state_modified: optBool(raw, "state_modified") ?? false,
        deduplicated: optBool(raw, "deduplicated") ?? false,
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
