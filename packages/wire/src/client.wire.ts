import {
  type AdmissionEmitResult,
  CapcliDomainError,
  DiagCode,
  type HealthRequest,
  type IpcMethod,
  type IpcRequestMap,
  type IpcResponseMap,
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
  type WireQuarantineSleep,
  type WireServerHandle,
  type WireTransport,
  assertStrictJcs,
  createCapcliError,
  decodeIpcResponse,
} from "@capcli/protocol";
import { encodeCursor, encodeQuarantineEntry, parseCursor } from "./cursor.core.js";
import { type IpcExchangeOptions, WireRpcError, createIpcServerRouter, requestIpcFrame } from "./frame.wire.js";
import type { CursorState, IpcHandlerTable, IpcServerRouterOptions, QuarantineEntry } from "./wire.types.js";

export interface WireClient extends WireQuarantineSleep<QuarantineEntry> {
  readonly logSnapshot: (req: LogSnapshotRequest) => Promise<LogSnapshotResponse>;
  readonly logTail: (req: LogTailRequest) => Promise<LogTailResponse>;
  readonly outboxClaim: (req: OutboxClaimRequest) => Promise<OutboxClaimResponse>;
  readonly outboxComplete: (req: OutboxCompleteRequest) => Promise<OutboxCompleteResponse>;
  readonly outboxAuthorize: (req: OutboxAuthorizeRequest) => Promise<OutboxAuthorizeResponse>;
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

const decodeUpstreamResponse = <M extends IpcMethod>(method: M, result: JcsValue): IpcResponseMap[M] => {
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
    const exchange: IpcExchangeOptions = {
      id: () => {
        nextId += 1;
        return String(nextId);
      },
      token: transport.token,
      label: "ipc transport",
      retryable: false,
    };
    const response = await requestIpcFrame(transport.request, method, req, exchange);
    if (!response.ok) throw new WireRpcError(response.error);
    return decodeUpstreamResponse(method, assertStrictJcs(response.result));
  };
  return Object.freeze({
    logSnapshot: (req: LogSnapshotRequest): Promise<LogSnapshotResponse> => call("log.snapshot", req),
    logTail: (req: LogTailRequest): Promise<LogTailResponse> => call("log.tail", req),
    outboxClaim: (req: OutboxClaimRequest): Promise<OutboxClaimResponse> => call("outbox.claim", req),
    outboxComplete: (req: OutboxCompleteRequest): Promise<OutboxCompleteResponse> => call("outbox.complete", req),
    outboxAuthorize: (req: OutboxAuthorizeRequest): Promise<OutboxAuthorizeResponse> => call("outbox.authorize", req),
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

export function createWireServer<TMethods extends IpcMethod>(
  transport: Pick<WireTransport, "serve" | "token" | "compareToken">,
  handlers: IpcHandlerTable<TMethods>,
  options: IpcServerRouterOptions = {},
): Promise<WireServerHandle> {
  const router = createIpcServerRouter(handlers, {
    ...options,
    ...(options.authenticate === undefined && options.token === undefined && transport.token !== undefined
      ? { token: transport.token }
      : {}),
    ...(options.authenticate === undefined && options.compareToken === undefined && transport.compareToken !== undefined
      ? { compareToken: transport.compareToken }
      : {}),
  });
  return transport.serve(router.handleFrame);
}
