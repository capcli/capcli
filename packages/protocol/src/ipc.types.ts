import type { AdmissionEmitInput, AdmissionEmitResult, ViewEnvelope, ViewQueryInput } from "./engine.types.js";
import type { IoReply, VaultRef } from "./resource.types.js";
import type { SchemaMetaMap } from "./schema.types.js";
import type { ResolvedViewSpec, ServerKind, VaultBackend } from "./system.types.js";
import type { DiagnosticCode, JcsObject, JcsValue, JournalOutcome, RpcErrorPayload, SecretLeakConfidence, Taint } from "./wire.types.js";

export type ServerStatus = "up" | "down" | "degraded" | "rebuilding";

interface ServerHealthLive {
  readonly id?: string | undefined;
  readonly ok: boolean;
  readonly high_water_commit_seq: number;
  readonly lag_commit_seq: number;
  readonly quarantined_count: number;
  readonly degraded: boolean;
  readonly rebuilding: boolean;
}

export type ServerHealth =
  | (ServerHealthLive & { readonly status: "up"; readonly ok: true; readonly degraded: false; readonly rebuilding: false })
  | (ServerHealthLive & { readonly status: "degraded"; readonly degraded: true; readonly rebuilding: false })
  | (ServerHealthLive & { readonly status: "rebuilding"; readonly rebuilding: true })
  | {
      readonly id?: string | undefined;
      readonly status: "down";
      readonly ok: false;
      readonly high_water_commit_seq: number;
      readonly lag_commit_seq?: number | undefined;
      readonly quarantined_count?: number | undefined;
      readonly degraded?: true | undefined;
      readonly rebuilding?: false | undefined;
      readonly last_exit_code?: number | undefined;
      readonly last_crash_at?: number | undefined;
    };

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

interface BundleSwapCore {
  readonly to_sha: string;
  readonly direction: "forward" | "rollback";
  readonly schema_hash: string;
}

export interface ChangefeedBundleChangedEntry extends BundleSwapCore {
  readonly kind: "bundle_changed";
  readonly commit_seq: number;
  readonly from_sha: string | null;
}

export type ChangefeedEntry = ChangefeedRowEntry | ChangefeedBundleChangedEntry;

export interface LogSnapshotRequest {
  readonly cell_types?: readonly string[] | undefined;
  readonly scope_keys?: readonly string[] | undefined;
  readonly meta_tags?: SchemaMetaMap | undefined;
  readonly mode: LogMode;
  readonly limit?: number;
  readonly after_key?: string | undefined;
  readonly max_taint?: Taint | undefined;
}

export interface LogSnapshotResponse {
  readonly entries: readonly ChangefeedRowEntry[];
  readonly snapshot_commit_seq: number;
  readonly bundle_sha: string | null;
  readonly has_more?: boolean | undefined;
  readonly next_cursor?: string | null | undefined;
}

export interface LogTailRequest extends Omit<LogSnapshotRequest, "limit" | "after_key"> {
  readonly after_seq: number;
  readonly limit: number;
  readonly outcomes?: readonly JournalOutcome[] | undefined;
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

export interface OutboxGeneration {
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
  readonly attempts: number;
  readonly leased_until: number;
  readonly status: "done" | "retry" | "ambiguous" | "failed";
  readonly http_status?: number | undefined;
  readonly error_code?: DiagnosticCode | undefined;
  readonly next_deliver_at?: number | undefined;
  readonly reply_payload?: IoReply | undefined;
}

export interface OutboxCompleteResponse {
  readonly settled: boolean;
}

export interface OutboxAuthorizeRequest {
  readonly io_id: string;
}

export interface OutboxAuthorizeResponse {
  readonly authorized: boolean;
  readonly error_code?: DiagnosticCode | undefined;
}

export type BundleSwapRequest = Pick<BundleSwapCore, "direction" | "schema_hash"> & {
  readonly bundle_sha256: string;
};

export interface BundleSwapResponse extends BundleSwapCore {
  readonly commit_seq: number;
  readonly from_sha: string | null;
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

export type QueryRouteRequest = ViewQueryInput & {
  readonly provider: string;
  readonly view: string;
  readonly max_taint?: Taint | undefined;
  readonly min_commit_seq?: number | undefined;
  readonly cursor?: string | undefined;
  readonly def?: ResolvedViewSpec | undefined;
};

export type QueryRouteResult = Omit<ViewEnvelope, "view_sha256" | "result_sha256" | "taint"> & {
  readonly taint: Taint;
  readonly view_sha256?: string | undefined;
  readonly result_sha256?: string | undefined;
};

export interface HealthRequest {
  readonly server_id?: string | undefined;
}

export interface RepairRequest {
  readonly provider: string;
  readonly drop_poison?: boolean | undefined;
}

export interface RepairResponse {
  readonly rebuilt: boolean;
  readonly high_water_commit_seq: number;
  readonly quarantined_count: number;
}

export interface VaultScanRequest {
  readonly text: string;
}

export interface VaultScanResponse {
  readonly leaked: boolean;
  readonly redacted?: string | undefined;
  readonly confidence?: SecretLeakConfidence | undefined;
  readonly kind?: string | undefined;
}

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

export interface VaultCheckRequest {
  readonly vault_refs: readonly VaultRef[];
}

export interface VaultCheckResponse {
  readonly ok: true;
  readonly checked_count: number;
}

export type WebhookAdmitRequest = Pick<AdmissionEmitInput, "target" | "payload" | "signal_id" | "scope_key" | "dedup_key"> & {
  readonly resource_id: string;
  readonly now_ms: number;
};

export type IpcMethod =
  | "log.snapshot"
  | "log.tail"
  | "outbox.claim"
  | "outbox.complete"
  | "outbox.authorize"
  | "bundle.swap"
  | "server.register"
  | "query.route"
  | "health"
  | "repair"
  | "vault.scan"
  | "vault.secret_set"
  | "vault.reload"
  | "vault.check"
  | "webhook.admit";

export interface IpcRequestMap {
  readonly "log.snapshot": LogSnapshotRequest;
  readonly "log.tail": LogTailRequest;
  readonly "outbox.claim": OutboxClaimRequest;
  readonly "outbox.complete": OutboxCompleteRequest;
  readonly "outbox.authorize": OutboxAuthorizeRequest;
  readonly "bundle.swap": BundleSwapRequest;
  readonly "server.register": ServerRegisterRequest;
  readonly "query.route": QueryRouteRequest;
  readonly health: HealthRequest;
  readonly repair: RepairRequest;
  readonly "vault.scan": VaultScanRequest;
  readonly "vault.secret_set": VaultSecretSetRequest;
  readonly "vault.reload": VaultReloadRequest;
  readonly "vault.check": VaultCheckRequest;
  readonly "webhook.admit": WebhookAdmitRequest;
}

export interface IpcResponseMap {
  readonly "log.snapshot": LogSnapshotResponse;
  readonly "log.tail": LogTailResponse;
  readonly "outbox.claim": OutboxClaimResponse;
  readonly "outbox.complete": OutboxCompleteResponse;
  readonly "outbox.authorize": OutboxAuthorizeResponse;
  readonly "bundle.swap": BundleSwapResponse;
  readonly "server.register": ServerRegisterResponse;
  readonly "query.route": QueryRouteResult;
  readonly health: ServerHealth;
  readonly repair: RepairResponse;
  readonly "vault.scan": VaultScanResponse;
  readonly "vault.secret_set": VaultSecretSetResponse;
  readonly "vault.reload": VaultReloadResponse;
  readonly "vault.check": VaultCheckResponse;
  readonly "webhook.admit": AdmissionEmitResult;
}

export interface IpcRequestFrame {
  readonly id: string;
  readonly method: IpcMethod;
  readonly token?: string | undefined;
  readonly params: JcsObject;
}

export type IpcResponseFrame =
  | { readonly id: string; readonly ok: true; readonly result: JcsValue }
  | { readonly id: string; readonly ok: false; readonly error: RpcErrorPayload };

export interface WireServerHandle {
  readonly stop: () => Promise<void>;
}

export interface WireQuarantineSleep<TEntry> {
  readonly appendQuarantine: (entry: TEntry) => Promise<void>;
  readonly countQuarantine: () => Promise<number>;
  readonly sleep: (ms: number) => Promise<void>;
}

export interface WireTransport extends WireQuarantineSleep<string> {
  readonly request: (frame: Uint8Array) => Promise<Uint8Array>;
  readonly serve: (handler: (frame: Uint8Array) => Promise<Uint8Array>) => Promise<WireServerHandle>;
  readonly loadCursor: () => Promise<string | null>;
  readonly saveCursorAtomic: (text: string) => Promise<void>;
  readonly token?: string | undefined;
  readonly compareToken?: ((expected: string, presented: string) => boolean) | undefined;
}
