import {
  type AdmissionEmitResult,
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
  readonly log_snapshot: (req: LogSnapshotRequest) => Promise<LogSnapshotResponse>;
  readonly log_tail: (req: LogTailRequest) => Promise<LogTailResponse>;
  readonly outbox_claim: (req: OutboxClaimRequest) => Promise<OutboxClaimResponse>;
  readonly outbox_complete: (req: OutboxCompleteRequest) => Promise<OutboxCompleteResponse>;
  readonly outbox_authorize: (req: OutboxAuthorizeRequest) => Promise<OutboxAuthorizeResponse>;
  readonly server_register: (req: ServerRegisterRequest) => Promise<ServerRegisterResponse>;
  readonly query_route: (req: QueryRouteRequest) => Promise<QueryRouteResult>;
  readonly health: (req?: HealthRequest) => Promise<ServerHealth>;
  readonly repair: (req: RepairRequest) => Promise<RepairResponse>;
  readonly vault_scan: (req: VaultScanRequest) => Promise<VaultScanResponse>;
  readonly vault_secret_set: (req: VaultSecretSetRequest) => Promise<VaultSecretSetResponse>;
  readonly vault_reload: (req: VaultReloadRequest) => Promise<VaultReloadResponse>;
  readonly vault_check: (req: VaultCheckRequest) => Promise<VaultCheckResponse>;
  readonly webhook_admit: (req: WebhookAdmitRequest) => Promise<AdmissionEmitResult>;
  readonly load_cursor: () => Promise<CursorState | null>;
  readonly save_cursor_atomic: (state: CursorState) => Promise<void>;
}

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
    try {
      return decodeIpcResponse(method, assertStrictJcs(response.result));
    } catch (err) {
      if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_CONTRACT_VIOLATION)
        throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: err.diagnostic.remedy, culprit: "engine" });
      throw err;
    }
  };
  return Object.freeze({
    log_snapshot: (req: LogSnapshotRequest): Promise<LogSnapshotResponse> => call("log.snapshot", req),
    log_tail: (req: LogTailRequest): Promise<LogTailResponse> => call("log.tail", req),
    outbox_claim: (req: OutboxClaimRequest): Promise<OutboxClaimResponse> => call("outbox.claim", req),
    outbox_complete: (req: OutboxCompleteRequest): Promise<OutboxCompleteResponse> => call("outbox.complete", req),
    outbox_authorize: (req: OutboxAuthorizeRequest): Promise<OutboxAuthorizeResponse> => call("outbox.authorize", req),
    server_register: (req: ServerRegisterRequest): Promise<ServerRegisterResponse> => call("server.register", req),
    query_route: (req: QueryRouteRequest): Promise<QueryRouteResult> => call("query.route", req),
    health: (req: HealthRequest = {}): Promise<ServerHealth> => call("health", req),
    repair: (req: RepairRequest): Promise<RepairResponse> => call("repair", req),
    vault_scan: (req: VaultScanRequest): Promise<VaultScanResponse> => call("vault.scan", req),
    vault_secret_set: async (req: VaultSecretSetRequest): Promise<VaultSecretSetResponse> => {
      const res = await call("vault.secret_set", req);
      if (res.vault_ref !== req.vault_ref)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `vault.secret_set vault_ref ${res.vault_ref} does not match request ${req.vault_ref}`,
          culprit: "engine",
        });
      return res;
    },
    vault_reload: (req: VaultReloadRequest): Promise<VaultReloadResponse> => call("vault.reload", req),
    vault_check: async (req: VaultCheckRequest): Promise<VaultCheckResponse> => {
      const res = await call("vault.check", req);
      if (res.checked_count !== req.vault_refs.length)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `vault.check checked_count ${res.checked_count} does not match ${req.vault_refs.length} requested refs`,
          culprit: "engine",
        });
      return res;
    },
    webhook_admit: (req: WebhookAdmitRequest): Promise<AdmissionEmitResult> => call("webhook.admit", req),
    load_cursor: async (): Promise<CursorState | null> => parseCursor(await transport.load_cursor()),
    save_cursor_atomic: (state: CursorState): Promise<void> => transport.save_cursor_atomic(encodeCursor(state)),
    append_quarantine: (entry: QuarantineEntry): Promise<void> => transport.append_quarantine(encodeQuarantineEntry(entry)),
    count_quarantine: (): Promise<number> => transport.count_quarantine(),
    sleep: (ms: number): Promise<void> => transport.sleep(ms),
  });
}

export function createWireServer<TMethods extends IpcMethod>(
  transport: Pick<WireTransport, "serve" | "token" | "compare_token">,
  handlers: IpcHandlerTable<TMethods>,
  options: IpcServerRouterOptions = {},
): Promise<WireServerHandle> {
  const router = createIpcServerRouter(handlers, {
    ...options,
    ...(options.authenticate === undefined && options.token === undefined && transport.token !== undefined
      ? { token: transport.token }
      : {}),
    ...(options.authenticate === undefined && options.compare_token === undefined && transport.compare_token !== undefined
      ? { compare_token: transport.compare_token }
      : {}),
  });
  return transport.serve(router.handle_frame);
}
