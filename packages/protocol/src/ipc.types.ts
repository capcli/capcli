import type { AdmissionEmitInput, AdmissionEmitResult, ViewEnvelope } from "./engine.types.js";
import type { IoReply, VaultRef } from "./resource.types.js";
import type { SchemaMetaMap } from "./schema.types.js";
import type { ServerKind, VaultBackend } from "./system.types.js";
import type { DiagnosticCode, JcsObject, JcsValue, JournalOutcome, Taint } from "./wire.types.js";

/**
 * Uniform capability IPC between the kernel bus and its equal-citizen
 * servers (io, sql_view, gov, surface, and polyglot view providers).
 * One framed JSON protocol, pull-only. Rights reuse the single grant
 * grammar: `view:journal`, `view:<provider>.<view>`,
 * `outbox:claim:<resource>`, `bundle:swap`.
 */

export type ServerStatus = "up" | "down" | "degraded" | "rebuilding";

export interface ServerHealth {
  readonly id?: string | undefined;
  readonly status?: ServerStatus | undefined;
  readonly ok: boolean;
  readonly high_water_commit_seq: number;
  readonly lag_commit_seq?: number | undefined;
  readonly quarantined_count?: number | undefined;
  readonly degraded?: boolean | undefined;
  readonly rebuilding?: boolean | undefined;
}

export type IpcRight = "view:journal" | `view:${string}.${string}` | `outbox:claim:${string}` | "bundle:swap";

export type LogMode = "state" | "history";

export interface ChangefeedRowEntry {
  readonly kind: "row";
  readonly commit_seq: number;
  readonly seq: number;
  readonly state_epoch: number;
  readonly schema_ver: number;
  readonly cell_type: string;
  readonly partition_key: string;
  readonly scope_key: string;
  readonly taint: Taint;
  readonly deleted_at: number | null;
  readonly ctx_ts: number;
  readonly post_state: JcsValue | null;
  readonly meta?: SchemaMetaMap | undefined;
}

export interface ChangefeedBundleChangedEntry {
  readonly kind: "bundle_changed";
  readonly commit_seq: number;
  readonly from_sha: string | null;
  readonly to_sha: string;
  readonly direction: "forward" | "rollback";
  readonly schema_hash: string;
}

export type ChangefeedEntry = ChangefeedRowEntry | ChangefeedBundleChangedEntry;

export interface LogSnapshotRequest {
  readonly cell_types?: readonly string[] | undefined;
  readonly scope_keys?: readonly string[] | undefined;
  readonly meta_tags?: SchemaMetaMap | undefined;
  readonly mode: LogMode;
}

export interface LogSnapshotResponse {
  readonly entries: readonly ChangefeedRowEntry[];
  readonly snapshot_commit_seq: number;
  readonly bundle_sha: string | null;
}

export interface LogTailRequest {
  readonly after_seq: number;
  readonly limit: number;
  readonly outcomes?: readonly JournalOutcome[] | undefined;
  readonly cell_types?: readonly string[] | undefined;
  readonly meta_tags?: SchemaMetaMap | undefined;
  readonly scope_keys?: readonly string[] | undefined;
  readonly mode: LogMode;
}

export interface LogTailResponse {
  readonly entries: readonly ChangefeedEntry[];
  readonly high_water_commit_seq: number;
}

export interface IpcOutboxLease {
  readonly io_id: string;
  readonly signal_id: string;
  readonly resource_id: string;
  readonly op: string;
  readonly scope_key: string;
  readonly request: JcsValue;
  readonly reply_to: string;
  readonly idempotency_key: string;
  readonly attempts: number;
  readonly leased_until: number;
}

export interface OutboxClaimRequest {
  readonly resource_ids: readonly string[];
  readonly limit: number;
}

export interface OutboxClaimResponse {
  readonly leases: readonly IpcOutboxLease[];
}

export interface OutboxCompleteRequest {
  readonly io_id: string;
  readonly status: "done" | "retry" | "ambiguous" | "failed";
  readonly http_status?: number | undefined;
  readonly error_code?: DiagnosticCode | undefined;
  readonly next_deliver_at?: number | undefined;
  readonly reply_payload?: IoReply | undefined;
}

export interface OutboxCompleteResponse {
  readonly settled: boolean;
}

export interface BundleSwapRequest {
  readonly bundle_sha256: string;
  readonly direction: "forward" | "rollback";
  readonly schema_hash: string;
}

export interface BundleSwapResponse {
  readonly commit_seq: number;
  readonly from_sha: string | null;
  readonly to_sha: string;
  readonly direction: "forward" | "rollback";
  readonly schema_hash: string;
}

export interface ServerRegisterRequest {
  readonly id: string;
  readonly kind: ServerKind;
  readonly views?: readonly string[] | undefined;
  readonly health?: ServerHealth | undefined;
}

export interface ServerRegisterResponse {
  readonly registered: true;
  readonly commit_seq: number;
}

export interface QueryRouteRequest {
  readonly provider: string;
  readonly view: string;
  readonly scope_key: string;
  readonly params: JcsObject;
  readonly max_taint?: Taint | undefined;
  readonly min_commit_seq?: number | undefined;
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}

/** Provider result; any provider-supplied hash is untrusted and never carried here. */
export type QueryRouteResult = Omit<ViewEnvelope, "view_sha256" | "result_sha256" | "taint"> & {
  readonly taint: Taint;
};

export interface HealthRequest {
  readonly server_id?: string | undefined;
}

export type HealthResponse = ServerHealth;

export interface RepairRequest {
  readonly provider: string;
  readonly drop_poison?: boolean | undefined;
}

export interface RepairResponse {
  readonly rebuilt: boolean;
  readonly high_water_commit_seq: number;
  readonly quarantined_count: number;
}

/** Literal vault-secret scan inside io-server; plaintext keys never cross out of it. */
export interface VaultScanRequest {
  readonly text: string;
}

export interface VaultScanResponse {
  readonly leaked: boolean;
  readonly redacted?: string | undefined;
}

/** User-supplied secret forwarded to io-server for storage; never returned. */
export interface VaultSecretSetRequest {
  readonly vault_ref: VaultRef;
  readonly secret: string;
}

export interface VaultSecretSetResponse {
  readonly vault_ref: VaultRef;
  readonly set: true;
  readonly vault_backend: VaultBackend;
  readonly source: "vault_file";
}

export interface VaultReloadRequest {
  readonly vault_refs: readonly VaultRef[];
}

export interface VaultReloadResponse {
  readonly reloaded_count: number;
  readonly vault_backend: VaultBackend;
  readonly env_sourced_refs: readonly string[];
}

/**
 * Isolated webhook admission: io-server verified the signature locally;
 * the kernel resolves the webhook permit by resource and admits under it
 * (permit rights/budget/scope checked kernel-side, never client-supplied).
 */
export type WebhookAdmitRequest = Pick<AdmissionEmitInput, "target" | "payload" | "signal_id" | "scope_key" | "dedup_key"> & {
  readonly resource_id: string;
  readonly now_ms: number;
};

export type WebhookAdmitResponse = AdmissionEmitResult;

export type IpcMethod =
  | "log.snapshot"
  | "log.tail"
  | "outbox.claim"
  | "outbox.complete"
  | "bundle.swap"
  | "server.register"
  | "query.route"
  | "health"
  | "repair"
  | "vault.scan"
  | "vault.secret_set"
  | "vault.reload"
  | "webhook.admit";

export interface IpcRequestMap {
  readonly "log.snapshot": LogSnapshotRequest;
  readonly "log.tail": LogTailRequest;
  readonly "outbox.claim": OutboxClaimRequest;
  readonly "outbox.complete": OutboxCompleteRequest;
  readonly "bundle.swap": BundleSwapRequest;
  readonly "server.register": ServerRegisterRequest;
  readonly "query.route": QueryRouteRequest;
  readonly health: HealthRequest;
  readonly repair: RepairRequest;
  readonly "vault.scan": VaultScanRequest;
  readonly "vault.secret_set": VaultSecretSetRequest;
  readonly "vault.reload": VaultReloadRequest;
  readonly "webhook.admit": WebhookAdmitRequest;
}

export interface IpcResponseMap {
  readonly "log.snapshot": LogSnapshotResponse;
  readonly "log.tail": LogTailResponse;
  readonly "outbox.claim": OutboxClaimResponse;
  readonly "outbox.complete": OutboxCompleteResponse;
  readonly "bundle.swap": BundleSwapResponse;
  readonly "server.register": ServerRegisterResponse;
  readonly "query.route": QueryRouteResult;
  readonly health: HealthResponse;
  readonly repair: RepairResponse;
  readonly "vault.scan": VaultScanResponse;
  readonly "vault.secret_set": VaultSecretSetResponse;
  readonly "vault.reload": VaultReloadResponse;
  readonly "webhook.admit": WebhookAdmitResponse;
}

export interface IpcRequestFrame {
  readonly id: string;
  readonly method: IpcMethod;
  readonly token?: string | undefined;
  readonly params: JcsObject;
}

export interface IpcErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

export type IpcResponseFrame =
  | { readonly id: string; readonly ok: true; readonly result: JcsValue }
  | { readonly id: string; readonly ok: false; readonly error: IpcErrorPayload };

export interface WireServerHandle {
  readonly stop: () => Promise<void>;
}

/**
 * Transport injected into the pure wire client/server: sockets, pipes,
 * files, timers, and token comparison are the host's job (runtime
 * ipc-transport in-process, or a peer's own platform code).
 */
export interface WireTransport {
  /** Send one framed request, resolve with the framed response bytes. */
  readonly request: (frame: Uint8Array) => Promise<Uint8Array>;
  /** Serve framed requests until the returned handle stops. */
  readonly serve: (handler: (frame: Uint8Array) => Promise<Uint8Array>) => Promise<WireServerHandle>;
  /** Raw cursor.json text, or null when no cursor is persisted yet. */
  readonly loadCursor: () => Promise<string | null>;
  /** Atomically replace cursor.json with `text` (tmp + rename on the host). */
  readonly saveCursorAtomic: (text: string) => Promise<void>;
  /** Append one NDJSON line to quarantine.ndjson. */
  readonly appendQuarantine: (line: string) => Promise<void>;
  /** Count quarantine.ndjson entries (0 when absent). */
  readonly countQuarantine: () => Promise<number>;
  readonly sleep: (ms: number) => Promise<void>;
  /** Per-boot channel token stamped on outgoing frames and checked on incoming ones. */
  readonly token?: string | undefined;
  /** Constant-time token comparison injected by the host; defaults to strict equality. */
  readonly compareToken?: ((expected: string, presented: string) => boolean) | undefined;
}
