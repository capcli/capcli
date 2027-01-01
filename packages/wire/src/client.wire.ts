import {
  type AdmissionEmitResult,
  type BundleSwapRequest,
  type BundleSwapResponse,
  CapcliDomainError,
  DiagCode,
  type HealthRequest,
  type IpcMethod,
  type IpcRequestMap,
  type IpcResponseMap,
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
  decodeIpcRequest,
  decodeIpcResponse,
  decodeIpcResponseFrame,
  encodeIpcFrame,
  isJcsObject,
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

const decodeUpstreamResponse = <M extends IpcMethod>(method: M, result: ReturnType<typeof assertStrictJcs>): IpcResponseMap[M] => {
  try {
    return decodeIpcResponse(method, result);
  } catch (err) {
    if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_CONTRACT_VIOLATION)
      throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: err.diagnostic.remedy, culprit: "engine" });
    throw err;
  }
};

export function createWireClient(transport: WireTransport): WireClient {
  let nextId = 0;
  const call = async <M extends IpcMethod>(method: M, req: IpcRequestMap[M]): Promise<IpcResponseMap[M]> => {
    const rawParams = toJcsValue(req);
    if (!isJcsObject(rawParams))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `ipc ${method} params must be an object`,
        culprit: "caller",
      });
    const params = stripUndefined({ ...decodeIpcRequest(method, rawParams) });
    nextId += 1;
    const id = String(nextId);
    const frame = encodeIpcFrame({
      id,
      method,
      ...(transport.token !== undefined ? { token: transport.token } : {}),
      params,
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
    if (!response.ok) throw new WireRpcError(response.error);
    return decodeUpstreamResponse(method, assertStrictJcs(response.result));
  };
  return Object.freeze({
    logSnapshot: (req: LogSnapshotRequest): Promise<LogSnapshotResponse> => call("log.snapshot", req),
    logTail: (req: LogTailRequest): Promise<LogTailResponse> => call("log.tail", req),
    outboxClaim: (req: OutboxClaimRequest): Promise<OutboxClaimResponse> => call("outbox.claim", req),
    outboxComplete: (req: OutboxCompleteRequest): Promise<OutboxCompleteResponse> => call("outbox.complete", req),
    outboxAuthorize: (req: OutboxAuthorizeRequest): Promise<OutboxAuthorizeResponse> => call("outbox.authorize", req),
    bundleSwap: (req: BundleSwapRequest): Promise<BundleSwapResponse> => call("bundle.swap", req),
    serverRegister: (req: ServerRegisterRequest): Promise<ServerRegisterResponse> => call("server.register", req),
    queryRoute: (req: QueryRouteRequest): Promise<QueryRouteResult> => call("query.route", req),
    health: (req: HealthRequest = {}): Promise<ServerHealth> => call("health", req),
    repair: (req: RepairRequest): Promise<RepairResponse> => call("repair", req),
    vaultScan: (req: VaultScanRequest): Promise<VaultScanResponse> => call("vault.scan", req),
    vaultSecretSet: async (req: VaultSecretSetRequest): Promise<VaultSecretSetResponse> => {
      const res = await call("vault.secret_set", req);
      if (res.vault_ref !== req.vault_ref)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `vault.secret_set vault_ref ${res.vault_ref} does not match request ${req.vault_ref}`,
          culprit: "engine",
        });
      return res;
    },
    vaultReload: (req: VaultReloadRequest): Promise<VaultReloadResponse> => call("vault.reload", req),
    vaultCheck: async (req: VaultCheckRequest): Promise<VaultCheckResponse> => {
      const res = await call("vault.check", req);
      if (res.checked_count !== req.vault_refs.length)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `vault.check checked_count ${res.checked_count} does not match ${req.vault_refs.length} requested refs`,
          culprit: "engine",
        });
      return res;
    },
    webhookAdmit: (req: WebhookAdmitRequest): Promise<AdmissionEmitResult> => call("webhook.admit", req),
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
