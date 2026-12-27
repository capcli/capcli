import {
  type BundleSwapRequest,
  type BundleSwapResponse,
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  DiagCode,
  type HealthRequest,
  type HealthResponse,
  type IpcMethod,
  type IpcOutboxLease,
  type JcsObject,
  type LogSnapshotRequest,
  type LogSnapshotResponse,
  type LogTailRequest,
  type LogTailResponse,
  type OutboxClaimRequest,
  type OutboxClaimResponse,
  type OutboxCompleteRequest,
  type OutboxCompleteResponse,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairRequest,
  type RepairResponse,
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
  type WebhookAdmitResponse,
  assertStrictJcs,
  boolParamOfCore,
  createCapcliError,
  decodeIpcFrame,
  decodeIpcResponseFrame,
  encodeIpcFrame,
  isJcsObject,
  numParamOfCore,
  strArrayParamOfCore,
  strParamOfCore,
  stripUndefined,
  toJcsValue,
  unknownArrayOf,
} from "@capcli/protocol";
import type { WireServerHandle, WireTransport } from "@capcli/protocol";
import { encodeCursor, encodeQuarantineEntry, parseCursor } from "./cursor.core.js";
import { WireRpcError, handleWireFrame } from "./frame.core.js";
import type { CursorState, QuarantineEntry, WireHandler } from "./wire.types.js";

export interface WireClient {
  readonly logSnapshot: (req: LogSnapshotRequest) => Promise<LogSnapshotResponse>;
  readonly logTail: (req: LogTailRequest) => Promise<LogTailResponse>;
  readonly outboxClaim: (req: OutboxClaimRequest) => Promise<OutboxClaimResponse>;
  readonly outboxComplete: (req: OutboxCompleteRequest) => Promise<OutboxCompleteResponse>;
  readonly bundleSwap: (req: BundleSwapRequest) => Promise<BundleSwapResponse>;
  readonly serverRegister: (req: ServerRegisterRequest) => Promise<ServerRegisterResponse>;
  readonly queryRoute: (req: QueryRouteRequest) => Promise<QueryRouteResult>;
  readonly health: (req?: HealthRequest) => Promise<HealthResponse>;
  readonly repair: (req: RepairRequest) => Promise<RepairResponse>;
  readonly vaultScan: (req: VaultScanRequest) => Promise<VaultScanResponse>;
  readonly vaultSecretSet: (req: VaultSecretSetRequest) => Promise<VaultSecretSetResponse>;
  readonly vaultReload: (req: VaultReloadRequest) => Promise<VaultReloadResponse>;
  readonly vaultCheck: (req: VaultCheckRequest) => Promise<VaultCheckResponse>;
  readonly webhookAdmit: (req: WebhookAdmitRequest) => Promise<WebhookAdmitResponse>;
  readonly loadCursor: () => Promise<CursorState | null>;
  readonly saveCursorAtomic: (state: CursorState) => Promise<void>;
  readonly appendQuarantine: (entry: QuarantineEntry) => Promise<void>;
  readonly countQuarantine: () => Promise<number>;
  readonly sleep: (ms: number) => Promise<void>;
}

const objArrayOf = (obj: JcsObject, key: string): readonly JcsObject[] => unknownArrayOf(obj[key]).filter(isJcsObject);

const decodeRowEntry = (entry: JcsObject): ChangefeedRowEntry => ({
  ...entry,
  kind: "row",
  commit_seq: numParamOfCore(entry, "commit_seq", 0),
  seq: numParamOfCore(entry, "seq", 0),
  state_epoch: numParamOfCore(entry, "state_epoch", 0),
  schema_ver: numParamOfCore(entry, "schema_ver", 0),
  cell_type: strParamOfCore(entry, "cell_type"),
  partition_key: strParamOfCore(entry, "partition_key"),
  scope_key: strParamOfCore(entry, "scope_key"),
  taint: entry["taint"] === "untrusted" ? "untrusted" : "clean",
  deleted_at: typeof entry["deleted_at"] === "number" ? entry["deleted_at"] : null,
  ctx_ts: numParamOfCore(entry, "ctx_ts", 0),
  post_state: entry["post_state"] ?? null,
});

const decodeChangefeedEntry = (entry: JcsObject): ChangefeedEntry =>
  entry["kind"] === "bundle_changed"
    ? {
        ...entry,
        kind: "bundle_changed",
        commit_seq: numParamOfCore(entry, "commit_seq", 0),
        from_sha: typeof entry["from_sha"] === "string" ? entry["from_sha"] : null,
        to_sha: strParamOfCore(entry, "to_sha"),
        direction: entry["direction"] === "rollback" ? "rollback" : "forward",
        schema_hash: strParamOfCore(entry, "schema_hash"),
      }
    : decodeRowEntry(entry);

const decodeLease = (lease: JcsObject): IpcOutboxLease => ({
  ...lease,
  io_id: strParamOfCore(lease, "io_id"),
  signal_id: strParamOfCore(lease, "signal_id"),
  resource_id: strParamOfCore(lease, "resource_id"),
  op: strParamOfCore(lease, "op"),
  scope_key: strParamOfCore(lease, "scope_key"),
  request: lease["request"] ?? null,
  reply_to: strParamOfCore(lease, "reply_to"),
  idempotency_key: strParamOfCore(lease, "idempotency_key"),
  attempts: numParamOfCore(lease, "attempts", 0),
  leased_until: numParamOfCore(lease, "leased_until", 0),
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
        entries: objArrayOf(raw, "entries").map(decodeRowEntry),
        snapshot_commit_seq: numParamOfCore(raw, "snapshot_commit_seq", 0),
        bundle_sha: typeof raw["bundle_sha"] === "string" ? raw["bundle_sha"] : null,
      };
    },
    logTail: async (req: LogTailRequest): Promise<LogTailResponse> => {
      const raw = await call("log.tail", { ...req });
      return {
        ...raw,
        entries: objArrayOf(raw, "entries").map(decodeChangefeedEntry),
        high_water_commit_seq: numParamOfCore(raw, "high_water_commit_seq", 0),
      };
    },
    outboxClaim: async (req: OutboxClaimRequest): Promise<OutboxClaimResponse> => {
      const raw = await call("outbox.claim", { ...req });
      return { ...raw, leases: objArrayOf(raw, "leases").map(decodeLease) };
    },
    outboxComplete: async (req: OutboxCompleteRequest): Promise<OutboxCompleteResponse> => {
      const raw = await call("outbox.complete", { ...req });
      return { ...raw, settled: boolParamOfCore(raw, "settled") };
    },
    bundleSwap: async (req: BundleSwapRequest): Promise<BundleSwapResponse> => {
      const raw = await call("bundle.swap", { ...req });
      return {
        ...raw,
        commit_seq: numParamOfCore(raw, "commit_seq", 0),
        from_sha: typeof raw["from_sha"] === "string" ? raw["from_sha"] : null,
        to_sha: strParamOfCore(raw, "to_sha"),
        direction: raw["direction"] === "rollback" ? "rollback" : "forward",
        schema_hash: strParamOfCore(raw, "schema_hash"),
      };
    },
    serverRegister: async (req: ServerRegisterRequest): Promise<ServerRegisterResponse> => {
      const raw = await call("server.register", { ...req });
      return { ...raw, registered: true, commit_seq: numParamOfCore(raw, "commit_seq", 0) };
    },
    queryRoute: async (req: QueryRouteRequest): Promise<QueryRouteResult> => {
      const raw = await call("query.route", { ...req });
      const pagination = isJcsObject(raw["pagination"]) ? raw["pagination"] : {};
      return {
        ...raw,
        items: objArrayOf(raw, "items"),
        pagination: {
          has_more: boolParamOfCore(pagination, "has_more"),
          next_cursor: typeof pagination["next_cursor"] === "string" ? pagination["next_cursor"] : null,
        },
        read_epoch: numParamOfCore(raw, "read_epoch", 0),
        taint: raw["taint"] === "untrusted" ? "untrusted" : "clean",
      };
    },
    health: async (req: HealthRequest = {}): Promise<HealthResponse> => {
      const raw = await call("health", { ...req });
      return { ...raw, ok: boolParamOfCore(raw, "ok"), high_water_commit_seq: numParamOfCore(raw, "high_water_commit_seq", 0) };
    },
    repair: async (req: RepairRequest): Promise<RepairResponse> => {
      const raw = await call("repair", { ...req });
      return {
        ...raw,
        rebuilt: boolParamOfCore(raw, "rebuilt"),
        high_water_commit_seq: numParamOfCore(raw, "high_water_commit_seq", 0),
        quarantined_count: numParamOfCore(raw, "quarantined_count", 0),
      };
    },
    vaultScan: async (req: VaultScanRequest): Promise<VaultScanResponse> => {
      const raw = await call("vault.scan", { ...req });
      return {
        ...raw,
        leaked: boolParamOfCore(raw, "leaked"),
        ...(typeof raw["redacted"] === "string" ? { redacted: raw["redacted"] } : {}),
      };
    },
    vaultSecretSet: async (req: VaultSecretSetRequest): Promise<VaultSecretSetResponse> => {
      const raw = await call("vault.secret_set", { ...req });
      return {
        ...raw,
        vault_ref: req.vault_ref,
        set: true,
        vault_backend: raw["vault_backend"] === "plaintext" ? "plaintext" : "aes256gcm",
        source: "vault_file",
      };
    },
    vaultReload: async (req: VaultReloadRequest): Promise<VaultReloadResponse> => {
      const raw = await call("vault.reload", { ...req });
      return {
        ...raw,
        reloaded_count: numParamOfCore(raw, "reloaded_count", 0),
        vault_backend: raw["vault_backend"] === "plaintext" ? "plaintext" : "aes256gcm",
        env_sourced_refs: strArrayParamOfCore(raw, "env_sourced_refs") ?? [],
      };
    },
    vaultCheck: async (req: VaultCheckRequest): Promise<VaultCheckResponse> => {
      const raw = await call("vault.check", { ...req });
      return { ...raw, ok: true, checked_count: numParamOfCore(raw, "checked_count", 0) };
    },
    webhookAdmit: async (req: WebhookAdmitRequest): Promise<WebhookAdmitResponse> => {
      const raw = await call("webhook.admit", { ...req, payload: toJcsValue(req.payload) });
      return {
        ...raw,
        signal_id: strParamOfCore(raw, "signal_id"),
        corr_id: strParamOfCore(raw, "corr_id"),
        state_modified: boolParamOfCore(raw, "state_modified"),
        deduplicated: boolParamOfCore(raw, "deduplicated"),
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
