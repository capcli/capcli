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
  type VaultReloadRequest,
  type VaultReloadResponse,
  type VaultScanRequest,
  type VaultScanResponse,
  type VaultSecretSetRequest,
  type VaultSecretSetResponse,
  type WebhookAdmitRequest,
  type WebhookAdmitResponse,
  assertStrictJcs,
  createCapcliError,
  decodeIpcFrame,
  decodeIpcResponseFrame,
  encodeIpcFrame,
  isJcsObject,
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
  readonly webhookAdmit: (req: WebhookAdmitRequest) => Promise<WebhookAdmitResponse>;
  readonly loadCursor: () => Promise<CursorState | null>;
  readonly saveCursorAtomic: (state: CursorState) => Promise<void>;
  readonly appendQuarantine: (entry: QuarantineEntry) => Promise<void>;
  readonly countQuarantine: () => Promise<number>;
  readonly sleep: (ms: number) => Promise<void>;
}

const numOf = (obj: JcsObject, key: string): number => (typeof obj[key] === "number" ? obj[key] : 0);
const strOf = (obj: JcsObject, key: string): string => (typeof obj[key] === "string" ? obj[key] : "");
const boolOf = (obj: JcsObject, key: string): boolean => obj[key] === true;
const objArrayOf = (obj: JcsObject, key: string): readonly JcsObject[] => unknownArrayOf(obj[key]).filter(isJcsObject);
const strArrayOf = (obj: JcsObject, key: string): readonly string[] =>
  unknownArrayOf(obj[key]).filter((v): v is string => typeof v === "string");

const decodeRowEntry = (entry: JcsObject): ChangefeedRowEntry => ({
  ...entry,
  kind: "row",
  commit_seq: numOf(entry, "commit_seq"),
  seq: numOf(entry, "seq"),
  state_epoch: numOf(entry, "state_epoch"),
  schema_ver: numOf(entry, "schema_ver"),
  cell_type: strOf(entry, "cell_type"),
  partition_key: strOf(entry, "partition_key"),
  scope_key: strOf(entry, "scope_key"),
  taint: entry["taint"] === "untrusted" ? "untrusted" : "clean",
  deleted_at: typeof entry["deleted_at"] === "number" ? entry["deleted_at"] : null,
  ctx_ts: numOf(entry, "ctx_ts"),
  post_state: entry["post_state"] ?? null,
});

const decodeChangefeedEntry = (entry: JcsObject): ChangefeedEntry =>
  entry["kind"] === "bundle_changed"
    ? {
        ...entry,
        kind: "bundle_changed",
        commit_seq: numOf(entry, "commit_seq"),
        from_sha: typeof entry["from_sha"] === "string" ? entry["from_sha"] : null,
        to_sha: strOf(entry, "to_sha"),
        direction: entry["direction"] === "rollback" ? "rollback" : "forward",
        schema_hash: strOf(entry, "schema_hash"),
      }
    : decodeRowEntry(entry);

const decodeLease = (lease: JcsObject): IpcOutboxLease => ({
  ...lease,
  io_id: strOf(lease, "io_id"),
  signal_id: strOf(lease, "signal_id"),
  resource_id: strOf(lease, "resource_id"),
  op: strOf(lease, "op"),
  scope_key: strOf(lease, "scope_key"),
  request: lease["request"] ?? null,
  reply_to: strOf(lease, "reply_to"),
  idempotency_key: strOf(lease, "idempotency_key"),
  attempts: numOf(lease, "attempts"),
  leased_until: numOf(lease, "leased_until"),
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
        snapshot_commit_seq: numOf(raw, "snapshot_commit_seq"),
        bundle_sha: typeof raw["bundle_sha"] === "string" ? raw["bundle_sha"] : null,
      };
    },
    logTail: async (req: LogTailRequest): Promise<LogTailResponse> => {
      const raw = await call("log.tail", { ...req });
      return {
        ...raw,
        entries: objArrayOf(raw, "entries").map(decodeChangefeedEntry),
        high_water_commit_seq: numOf(raw, "high_water_commit_seq"),
      };
    },
    outboxClaim: async (req: OutboxClaimRequest): Promise<OutboxClaimResponse> => {
      const raw = await call("outbox.claim", { ...req });
      return { ...raw, leases: objArrayOf(raw, "leases").map(decodeLease) };
    },
    outboxComplete: async (req: OutboxCompleteRequest): Promise<OutboxCompleteResponse> => {
      const raw = await call("outbox.complete", { ...req });
      return { ...raw, settled: boolOf(raw, "settled") };
    },
    bundleSwap: async (req: BundleSwapRequest): Promise<BundleSwapResponse> => {
      const raw = await call("bundle.swap", { ...req });
      return {
        ...raw,
        commit_seq: numOf(raw, "commit_seq"),
        from_sha: typeof raw["from_sha"] === "string" ? raw["from_sha"] : null,
        to_sha: strOf(raw, "to_sha"),
        direction: raw["direction"] === "rollback" ? "rollback" : "forward",
        schema_hash: strOf(raw, "schema_hash"),
      };
    },
    serverRegister: async (req: ServerRegisterRequest): Promise<ServerRegisterResponse> => {
      const raw = await call("server.register", { ...req });
      return { ...raw, registered: true, commit_seq: numOf(raw, "commit_seq") };
    },
    queryRoute: async (req: QueryRouteRequest): Promise<QueryRouteResult> => {
      const raw = await call("query.route", { ...req });
      const pagination = isJcsObject(raw["pagination"]) ? raw["pagination"] : {};
      return {
        ...raw,
        items: objArrayOf(raw, "items"),
        pagination: {
          has_more: boolOf(pagination, "has_more"),
          next_cursor: typeof pagination["next_cursor"] === "string" ? pagination["next_cursor"] : null,
        },
        read_epoch: numOf(raw, "read_epoch"),
        taint: raw["taint"] === "untrusted" ? "untrusted" : "clean",
      };
    },
    health: async (req: HealthRequest = {}): Promise<HealthResponse> => {
      const raw = await call("health", { ...req });
      return { ...raw, ok: boolOf(raw, "ok"), high_water_commit_seq: numOf(raw, "high_water_commit_seq") };
    },
    repair: async (req: RepairRequest): Promise<RepairResponse> => {
      const raw = await call("repair", { ...req });
      return {
        ...raw,
        rebuilt: boolOf(raw, "rebuilt"),
        high_water_commit_seq: numOf(raw, "high_water_commit_seq"),
        quarantined_count: numOf(raw, "quarantined_count"),
      };
    },
    vaultScan: async (req: VaultScanRequest): Promise<VaultScanResponse> => {
      const raw = await call("vault.scan", { ...req });
      return {
        ...raw,
        leaked: boolOf(raw, "leaked"),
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
        reloaded_count: numOf(raw, "reloaded_count"),
        vault_backend: raw["vault_backend"] === "plaintext" ? "plaintext" : "aes256gcm",
        env_sourced_refs: strArrayOf(raw, "env_sourced_refs"),
      };
    },
    webhookAdmit: async (req: WebhookAdmitRequest): Promise<WebhookAdmitResponse> => {
      const raw = await call("webhook.admit", { ...req, payload: toJcsValue(req.payload) });
      return {
        ...raw,
        signal_id: strOf(raw, "signal_id"),
        corr_id: strOf(raw, "corr_id"),
        state_modified: boolOf(raw, "state_modified"),
        deduplicated: boolOf(raw, "deduplicated"),
      };
    },
    loadCursor: async (): Promise<CursorState | null> => parseCursor(await transport.loadCursor()),
    saveCursorAtomic: (state: CursorState): Promise<void> => transport.saveCursorAtomic(encodeCursor(state)),
    appendQuarantine: (entry: QuarantineEntry): Promise<void> => transport.appendQuarantine(encodeQuarantineEntry(entry)),
    countQuarantine: (): Promise<number> => transport.countQuarantine(),
    sleep: (ms: number): Promise<void> => transport.sleep(ms),
  });
}

/** Serve health / repair / query.route frames from the kernel bus via the injected transport. */
export function createWireServer(transport: WireTransport, handler: WireHandler): Promise<WireServerHandle> {
  return transport.serve((frame) =>
    handleWireFrame(frame, handler, {
      ...(transport.token !== undefined ? { token: transport.token } : {}),
      ...(transport.compareToken !== undefined ? { compareToken: transport.compareToken } : {}),
    }),
  );
}
