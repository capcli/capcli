export { createWireClient, createWireServer } from "./client.wire.js";
export type { WireClient } from "./client.wire.js";
export { countQuarantineEntries, encodeCursor, encodeQuarantineEntry, parseCursor, parseQuarantine } from "./cursor.core.js";
export { WireRpcError, handleIpcFrame, handleWireFrame } from "./frame.core.js";
export type { WireFrameAuth } from "./frame.core.js";
export type { CursorState, QuarantineEntry, WireHandler, WireServeRequest } from "./wire.types.js";
export type { WireServerHandle, WireTransport } from "@capcli/protocol";
export type {
  BundleSwapRequest,
  BundleSwapResponse,
  ChangefeedBundleChangedEntry,
  ChangefeedEntry,
  ChangefeedRowEntry,
  HealthRequest,
  HealthResponse,
  IpcMethod,
  IpcOutboxLease,
  LogSnapshotRequest,
  LogSnapshotResponse,
  LogTailRequest,
  LogTailResponse,
  OutboxClaimRequest,
  OutboxClaimResponse,
  OutboxCompleteRequest,
  OutboxCompleteResponse,
  QueryRouteRequest,
  QueryRouteResult,
  RepairRequest,
  RepairResponse,
  ServerHealth,
  ServerKind,
  ServerRegisterRequest,
  ServerRegisterResponse,
  VaultCheckRequest,
  VaultCheckResponse,
  VaultReloadRequest,
  VaultReloadResponse,
  VaultScanRequest,
  VaultScanResponse,
  VaultSecretSetRequest,
  VaultSecretSetResponse,
} from "@capcli/protocol";
