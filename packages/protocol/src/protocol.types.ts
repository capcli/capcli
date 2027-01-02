import type { AdmissionEmitInput, AdmissionEmitResult, IoReply, ViewEnvelope, ViewQueryInput } from "./engine.types.js";
import type { ChangeClass, HttpMethod, RegistryJson, ResolvedViewSpec, RiskCard, RuntimeEnv, ServerKind } from "./system.types.js";
import type { VaultBackend, VaultRef } from "./system.types.js";
import type { Diagnostic, DiagnosticCode, JcsObject, JcsValue, JournalOutcome, Principal, RpcErrorPayload } from "./wire.types.js";
import type { SchemaMetaMap, SchemaNode, SecretLeakConfidence, Taint } from "./wire.types.js";

export interface SourceArchiveEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface SourceArchive {
  readonly entries: readonly SourceArchiveEntry[];
  readonly slice?: string | undefined;
}

export interface VerifyOptions {
  readonly fast?: boolean | undefined;
  readonly contracts_only?: boolean | undefined;
  readonly infer_rights?: boolean | undefined;
  readonly slice?: string | undefined;
  readonly ts_lib_dir?: string | undefined;
  readonly worktree_dir?: string | undefined;
  readonly bundles_dir?: string | undefined;
}

export type VerifyStageName =
  | "ast_purity"
  | "compile"
  | "determinism"
  | "resources"
  | "view_proof"
  | "view_isolation"
  | "snapshot"
  | "scenarios"
  | "surface_golden";

export interface VerifyStageResult {
  readonly stage: VerifyStageName;
  readonly ok: boolean;
  readonly duration_ms: number;
  readonly diagnostics: readonly Diagnostic[];
  readonly requires_approval?: boolean | undefined;
}

export interface StagedBundleArtifact {
  readonly bundle_sha256: string;
  readonly bundle_dir: string;
  readonly registry: RegistryJson;
  readonly contracts_dts: string;
  readonly cell_js_files: Readonly<Record<string, Uint8Array>>;
  readonly vault_refs: readonly VaultRef[];
}

export interface VerifyReport {
  readonly ok: boolean;
  readonly bundle_sha256: string;
  readonly registry: RegistryJson;
  readonly contracts_dts: string;
  readonly stages: readonly VerifyStageResult[];
  readonly staged_bundle?: StagedBundleArtifact | undefined;
  readonly inferred_rights?: Readonly<Record<string, readonly string[]>> | undefined;
}

export type ApplyDecisionOutcome = "applied" | "pending_approval" | "staged" | "rejected";

export type QueuedApplyStatus = "pending" | "approved" | "rejected" | "expired";

export interface QueuedApplyRow {
  readonly id: string;
  readonly root_id: string;
  readonly bundle_sha256: string;
  readonly base_bundle_sha: string | null;
  readonly env: RuntimeEnv;
  readonly change_class: ChangeClass;
  readonly proposed_by: string;
  readonly created_at: number;
  readonly status: QueuedApplyStatus;
}

export interface ApplyOptions {
  readonly env?: RuntimeEnv | undefined;
  readonly principal: Principal;
  readonly root_id: string;
  readonly proposed_by: string;
  readonly intent?: string | undefined;
  readonly base_bundle_sha?: string | null | undefined;
  readonly stage?: boolean | undefined;
  readonly approve_pending_id?: string | undefined;
  readonly state_dir: string;
  readonly bundles_dir: string;
  readonly snapshot_dir: string;
  readonly worktree_dir?: string | undefined;
}

export interface ApplyResult {
  readonly outcome: ApplyDecisionOutcome;
  readonly bundle_sha256: string;
  readonly change_class: ChangeClass;
  readonly pending_id?: string | undefined;
  readonly risk_card: RiskCard;
  readonly snapshot_id?: string | undefined;
}

export interface OpenApiOpLock {
  readonly op_id: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly req: SchemaNode;
  readonly res: SchemaNode;
}

export interface OpenApiSyncInput {
  readonly resource_id: string;
  readonly source: string;
  readonly ops: readonly string[];
  readonly fetch_remote: boolean;
}

export interface OpenApiSyncResult {
  readonly resource_id: string;
  readonly spec_sha256: string;
  readonly ops: readonly OpenApiOpLock[];
  readonly generated_ts: string;
}

export interface PermitAuthContext {
  readonly bearer_token?: string | undefined;
  readonly host_uid?: number | undefined;
  readonly verified_identity?: string | undefined;
}

interface PermitCore {
  readonly root_id: string;
  readonly principal: Principal;
  readonly taint: Taint;
  readonly scope_key: string;
  readonly turn_budget: number;
}

export interface AuthenticatedPermit extends PermitCore {
  readonly id: string;
  readonly rights: readonly string[];
}

export interface PermitGrantInput extends PermitCore {
  readonly rights: readonly string[];
  readonly webhook_resource?: string | undefined;
  readonly expires_at?: number | undefined;
}

export interface PermitGrantResult extends PermitCore {
  readonly permit_id: string;
  readonly token: string;
}

export interface PermitSummary extends PermitCore {
  readonly id: string;
  readonly rights: readonly string[];
  readonly webhook_resource: string | null;
  readonly paused_until: number | null;
  readonly expires_at: number | null;
  readonly revoked_at: number | null;
}

export interface RawHttpRequest {
  readonly method: string;
  readonly target: string;
  readonly path: string;
  readonly version: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export interface HttpResponseShape<TBody> {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: TBody | undefined;
}

export type RawHttpResponse = HttpResponseShape<string | Uint8Array>;

export interface TlsConfig {
  readonly ca?: string | undefined;
  readonly cert?: string | undefined;
  readonly key?: string | undefined;
  readonly reject_unauthorized?: boolean | undefined;
}

export interface TlsOptions extends Omit<TlsConfig, "cert" | "key"> {
  readonly cert: string;
  readonly key: string;
  readonly request_cert?: boolean | undefined;
}

export interface MetricsAuthOptions {
  readonly metrics_token?: string | undefined;
}

export interface TlsLabels {
  readonly cert: string;
  readonly key: string;
  readonly ca: string;
}

export interface RawHttpServerOptions {
  readonly hostname: string;
  readonly port: number;
  readonly max_body_bytes: number;
  readonly tls?: TlsOptions | undefined;
  readonly idle_timeout_ms?: number | undefined;
  readonly max_connections?: number | undefined;
}

export interface RawHttpServerHandle {
  readonly hostname: string;
  readonly port: number;
  readonly stop: () => Promise<void>;
}

export type RawHttpHandler = (req: RawHttpRequest, serverPort: number) => Promise<RawHttpResponse>;
export type RawHttpErrorFormatter = (status: number, message: string) => RawHttpResponse;

export type ScenarioIoSequenceStep<TBody = JcsValue> = HttpResponseShape<TBody>;

export interface ScenarioIoFault {
  readonly kind: "timeout_post_egress" | "network_error" | "upstream_status";
  readonly status?: number | undefined;
}

export type ScenarioQueryResult<TRow = JcsObject> = Omit<ViewEnvelope, "items" | "stale_snapshot"> & {
  readonly items: readonly TRow[];
};

export interface ScenarioDrainOptions {
  readonly hold_io?: readonly (readonly [string, string])[] | undefined;
}

export interface ScenarioScopeView {
  readonly query: (viewId: string, params: JcsObject) => ScenarioQueryResult;
}

export interface ScenarioHarness {
  readonly nowMs: () => number;
  readonly emit: (target: string, payload: JcsValue) => Promise<void>;
  readonly emitUntrusted: (target: string, payload: JcsValue) => Promise<void>;
  readonly drain: (opts?: ScenarioDrainOptions) => Promise<void>;
  readonly advanceClockMs: (ms: number) => void;
  readonly mockIo: (resource_id: string, op: string, body: JcsValue) => void;
  readonly mockIoSequence: (resource_id: string, op: string, steps: readonly ScenarioIoSequenceStep[]) => void;
  readonly mockIoFault: (resource_id: string, op: string, fault: ScenarioIoFault) => void;
  readonly reconcileIo: (resource_id: string, op: string, resolution: "ok" | "fail", payload?: JcsValue) => void;
  readonly injectWebhook: (resource_id: string, body: JcsValue) => Promise<void>;
  readonly assertCell: (cell_id: string, partition_key: string, pred: (state: JcsObject | null) => boolean) => void;
  readonly assertDenied: (fn: () => Promise<void> | void, expectedCode: DiagnosticCode) => Promise<void>;
  readonly assert: (cond: boolean, message: string) => void;
  readonly query: (viewId: string, params: JcsObject) => ScenarioQueryResult;
  readonly asScope: (scope_key: string, fn: (scope: ScenarioScopeView) => void) => void;
}

export interface ScenarioSpec<THarness = ScenarioHarness> {
  readonly id: string;
  readonly scope_key: string;
  readonly run: (t: THarness) => Promise<void> | void;
}

export interface IpcFrameCodec {
  readonly decodeFrames: (bytes: Uint8Array) => { readonly values: readonly JcsValue[]; readonly rest: Uint8Array };
  readonly encodeFrame: (value: JcsValue) => Uint8Array;
}

export type ServerStatus = "up" | "down" | "degraded" | "rebuilding";

export interface ServerHealthLive {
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

export type IpcRight = "view:journal" | `view:${string}.${string}` | `outbox:claim:${string}`;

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

interface BundleChangedCore {
  readonly to_sha: string;
  readonly direction: "forward" | "rollback";
  readonly schema_hash: string;
}

export interface ChangefeedBundleChangedEntry extends BundleChangedCore {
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

export type VaultMethod = "health" | "vault.scan" | "vault.secret_set" | "vault.reload" | "vault.check";

export type IpcMethod =
  | "log.snapshot"
  | "log.tail"
  | "outbox.claim"
  | "outbox.complete"
  | "outbox.authorize"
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
  readonly append_quarantine: (entry: TEntry) => Promise<void>;
  readonly count_quarantine: () => Promise<number>;
  readonly sleep: (ms: number) => Promise<void>;
}

export interface WireTransport extends WireQuarantineSleep<string> {
  readonly request: (frame: Uint8Array) => Promise<Uint8Array>;
  readonly serve: (handler: (frame: Uint8Array) => Promise<Uint8Array>) => Promise<WireServerHandle>;
  readonly load_cursor: () => Promise<string | null>;
  readonly save_cursor_atomic: (text: string) => Promise<void>;
  readonly token?: string | undefined;
  readonly compare_token?: ((expected: string, presented: string) => boolean) | undefined;
}
