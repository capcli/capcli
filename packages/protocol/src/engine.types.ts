import type {
  DiagnosticCode,
  Effect,
  JcsObject,
  JcsValue,
  SchemaMetaMap,
  SchemaNode,
  SendDeliveryFields,
  SignalPrecondition,
  SignalPriority,
} from "./wire.types.js";
import type { Taint, TurnInputEnvelope, TurnOutputEnvelope, TurnViewData, ViewFenceSpec } from "./wire.types.js";

export interface EngineStoreHandle {
  readonly db_path: string;
  readonly close: () => void;
}

export interface BlobRow {
  readonly sha256: string;
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly created_at: number;
}

export type BundleRow = AppliedBundleInput & { readonly created_at: number };

export interface RuntimeMetaRow {
  readonly id: 1;
  readonly instance_id: string;
  readonly write_seq: number;
  readonly commit_seq: number;
  readonly active_bundle_sha: string | null;
  readonly verified_bundle_sha: string | null;
  readonly instance_config_json: string;
  readonly mirror_epoch: number;
  readonly mirror_gen: number;
  readonly heartbeat_ts: number;
}

export interface ViewQueryInput {
  readonly scope_key: string;
  readonly params: JcsObject;
  readonly limit?: number | undefined;
  readonly after_key?: string | undefined;
  readonly cut_key?: string | undefined;
}

export interface ViewPagination {
  readonly has_more: boolean;
  readonly next_cursor: string | null;
}

export interface ViewEnvelope {
  readonly items: readonly JcsObject[];
  readonly pagination: ViewPagination;
  readonly view_sha256: string;
  readonly result_sha256: string;
  readonly read_epoch: number;
  readonly stale_snapshot?: boolean | undefined;
  readonly degraded?: boolean | undefined;
  readonly quarantined_count?: number | undefined;
  readonly taint?: Taint | undefined;
}

export interface AdmissionEmitInput {
  readonly target: string;
  readonly payload: JcsValue;
  readonly schema: SchemaNode;
  readonly permit_id: string;
  readonly signal_id: string;
  readonly taint: Taint;
  readonly require_clean?: boolean | undefined;
  readonly scope_key: string;
  readonly corr_id?: string | undefined;
  readonly dedup_key?: string | undefined;
  readonly dedup_global?: boolean | undefined;
  readonly priority?: SignalPriority | undefined;
  readonly precondition?: SignalPrecondition | undefined;
  readonly audit_meta_json?: string | undefined;
  readonly now_ms?: number | undefined;
}

export interface AdmissionEmitResult {
  readonly signal_id: string;
  readonly corr_id: string;
  readonly state_modified: boolean;
  readonly deduplicated: boolean;
}

export interface DispatchCycleResult {
  readonly claimed: number;
  readonly committed: number;
  readonly failed: number;
}

export type IoReply<TData = JcsValue> =
  | {
      readonly ok: true;
      readonly data: TData;
      readonly error_code?: undefined;
      readonly http_status?: number | undefined;
      readonly io_id?: string | undefined;
    }
  | {
      readonly ok: false;
      readonly data?: undefined;
      readonly error_code: string;
      readonly http_status?: number | undefined;
      readonly io_id?: string | undefined;
    };

export type IoExecutionResult =
  | {
      readonly status: "done";
      readonly http_status?: number | undefined;
      readonly error_code?: undefined;
      readonly next_deliver_at?: undefined;
      readonly reply_payload?: IoReply | undefined;
    }
  | {
      readonly status: "retry";
      readonly http_status?: number | undefined;
      readonly error_code: DiagnosticCode;
      readonly next_deliver_at: number;
      readonly reply_payload?: IoReply | undefined;
    }
  | {
      readonly status: "ambiguous" | "failed";
      readonly http_status?: number | undefined;
      readonly error_code: DiagnosticCode;
      readonly next_deliver_at?: undefined;
      readonly reply_payload?: IoReply | undefined;
    };

export type ReconcileIoInput =
  | { readonly io_id: string; readonly resolution: "ok"; readonly payload?: JcsValue | undefined }
  | { readonly io_id: string; readonly resolution: "fail"; readonly error_code?: DiagnosticCode | undefined };

export interface WebhookIngressInput {
  readonly headers: Readonly<Record<string, string>>;
  readonly raw_body: string;
  readonly now_ms: number;
}

export interface WebhookIngressResult {
  readonly http_status: 202 | 400 | 401 | 413 | 415 | 429;
  readonly signal_id?: string | undefined;
  readonly deduplicated?: boolean | undefined;
}

export interface WebhookServerHandle {
  readonly addr: string;
  readonly stop: () => Promise<void>;
}

export interface ReadonlyViewRows {
  readonly items: readonly JcsObject[];
  readonly read_epoch: number;
  readonly stale_snapshot: boolean;
}

export interface HttpTransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface IoOutboxRowLike {
  readonly id: string;
  readonly signal_id: string;
  readonly resource_id: string;
  readonly op: string;
  readonly scope_key: string;
  readonly req_json: string;
  readonly reply_to: string;
  readonly idempotency_key: string;
  readonly attempts: number;
  readonly leased_until: number | null;
}

export interface IoOutboxQuotaRecord {
  readonly row: IoOutboxRowLike;
  readonly permit_id: string;
  readonly min_count: number;
  readonly month_count: number;
}

export interface MirrorHead {
  readonly epoch: number;
  readonly holder_id: string;
  readonly gen: number;
  readonly wal_bytes: number;
  readonly base_key: string;
  readonly heartbeat_ts: number;
}

export interface MirrorLease {
  readonly head: MirrorHead;
  readonly etag: string;
}

export interface MirrorConfig {
  readonly uri: string;
  readonly region?: string | undefined;
  readonly sync?: boolean | undefined;
}

export interface LifecycleSweepResult {
  readonly tombstones_deleted: number;
  readonly blobs_deleted: number;
  readonly archived_journal_rows: number;
}

export interface SnapshotBackupResult {
  readonly snapshot_id: string;
  readonly file_path: string;
}

export interface CellRepairResult {
  readonly cell_type: string;
  readonly scope_key: string;
  readonly partition_key: string;
  readonly status: "active";
  readonly dropped_poison: boolean;
}

export interface PrometheusSnapshot {
  readonly quarantined_cells: number;
  readonly dlq_depth: number;
  readonly ambiguous_io: number;
  readonly wal_bytes: number;
  readonly free_disk_pct: number;
  readonly secret_leaks: number;
}

export interface AppliedBundleInput {
  readonly bundle_sha256: string;
  readonly registry_json: string;
  readonly contracts_dts: string;
  readonly artifacts_zst: Uint8Array;
}

export interface BlobRefInput {
  readonly scope_key: string;
  readonly ref_kind: string;
  readonly ref_id: string;
}

export interface SimulateTurnInput {
  readonly target: string;
  readonly payload: JcsValue;
  readonly permit_id: string;
  readonly scope_key: string;
  readonly taint: Taint;
  readonly pre_state_override?: JcsValue | null | undefined;
  readonly pre_state_source?: "fixture" | "override" | undefined;
  readonly prefetched_override?: Readonly<Record<string, TurnViewData>> | undefined;
  readonly source_schema_ver?: number | undefined;
  readonly expected_epoch?: number | undefined;
  readonly view_fence?: ViewFenceSpec | undefined;
  readonly ts_override?: number | undefined;
}

export interface SimulateTurnResult {
  readonly pre_state: JcsValue | null;
  readonly pre_state_source: "live" | "fixture" | "override";
  readonly pre_status: string | null;
  readonly next_status: string | null;
  readonly effects: readonly Effect[];
  readonly logs: readonly string[];
  readonly would_deny: readonly DiagnosticCode[];
  readonly state_modified: false;
}

export interface LiveCellSummary {
  readonly cell_type: string;
  readonly rows: number;
  readonly status_counts: Readonly<Record<string, number>>;
  readonly quarantined: number;
  readonly dlq: number;
}

export interface AttentionSnapshot {
  readonly quarantined: number;
  readonly dlq: number;
  readonly ambiguous_io: number;
  readonly awaiting_approval: number;
}

export interface ObservedTransition {
  readonly msg: string;
  readonly from_status: string | null;
  readonly to_status: string;
  readonly count: number;
}

export type IoOutboxStatus = "pending" | "in_flight" | "done" | "ambiguous" | "failed";

export interface SafeRetireMetrics {
  readonly queued_signals_by_cell: Readonly<Record<string, number>>;
  readonly pending_io_by_cell: Readonly<Record<string, number>>;
}

export interface CellStateUpgrade {
  readonly cell_type: string;
  readonly scope_key: string;
  readonly partition_key: string;
  readonly expected_epoch: number;
  readonly to_schema_ver: number;
  readonly next_json_state: string;
}

export interface SignalPayloadUpgrade {
  readonly signal_id: string;
  readonly to_schema_ver: number;
  readonly next_payload_ref: string;
}

export interface FullCutoverCommitInput {
  readonly bundle: AppliedBundleInput;
  readonly expected_base_sha: string | null;
  readonly cell_upgrades: readonly CellStateUpgrade[];
  readonly signal_upgrades: readonly SignalPayloadUpgrade[];
  readonly cell_indexes: Readonly<Record<string, readonly (string | readonly string[])[]>>;
  readonly cell_schema_vers: Readonly<Record<string, number>>;
  readonly max_indexes: number;
  readonly approve_pending_id?: string | undefined;
  readonly now_ms: number;
}

export type EntityVisibility = "public" | "private";

export interface ModuleFields {
  readonly module?: string | undefined;
  readonly visibility?: EntityVisibility | undefined;
}

export type CellMode = "stateless" | "partitioned" | "singleton";

export type CellConcurrency =
  | { readonly mode: "stateless" }
  | { readonly mode: "singleton" }
  | { readonly mode: "partitioned"; readonly partition_by: string };

export type CellStatus = "active" | "paused" | "quarantined" | "retired" | "deleted";

export type TransitionPair = readonly [string, string];

export interface CellLimits {
  readonly turn_budget_ceiling?: number | undefined;
}

export type PrefetchParamBinding =
  | { readonly source: "payload" | "state"; readonly path: string; readonly fallback?: string | number | boolean | null | undefined }
  | { readonly source: "const"; readonly value: string | number | boolean | null };

export interface PrefetchBindingSpec {
  readonly view_id: string;
  readonly params?: Readonly<Record<string, PrefetchParamBinding>> | undefined;
}

export type CellRight = `emit:${string}` | `io:${string}` | `view:${string}`;

export interface CellMessageManifest {
  readonly schema: SchemaNode;
  readonly prefetch?: Readonly<Record<string, PrefetchBindingSpec>> | undefined;
  readonly require_clean: boolean;
  readonly require_right?: string | undefined;
  readonly transitions?: readonly TransitionPair[] | undefined;
}

export interface CellSubscribeManifest {
  readonly schema: SchemaNode;
  readonly require_clean: boolean;
  readonly transitions?: readonly TransitionPair[] | undefined;
}

export interface CellManifest {
  readonly id: string;
  readonly doc: string;
  readonly summary?: string | undefined;
  readonly supersedes?: string | undefined;
  readonly schema_ver: number;
  readonly concurrency: CellConcurrency;
  readonly retired: boolean;
  readonly indexes: readonly (string | readonly string[])[];
  readonly prefetch?: Readonly<Record<string, PrefetchBindingSpec>> | undefined;
  readonly state_schema: SchemaNode | null;
  readonly required_rights: readonly string[];
  readonly limits: CellLimits;
  readonly meta?: SchemaMetaMap | undefined;
  readonly messages: Readonly<Record<string, CellMessageManifest>>;
  readonly subscribes: Readonly<Record<string, CellSubscribeManifest>>;
}

export type EffectLike = Effect | readonly Effect[] | false | null | undefined;

export interface CellViewSlot<TRow = JcsObject> {
  readonly items: readonly TRow[];
  readonly one: () => TRow | undefined;
  readonly fence: () => ViewFenceSpec;
}

export interface CellSendOptions extends SendDeliveryFields {
  readonly partition_key?: string | undefined;
}

export interface CellTimeoutSpec<TSelfTarget extends string = string, TTimeoutPayload = unknown> {
  readonly timeout_slot: string;
  readonly timeout_ms: number;
  readonly on_timeout: TSelfTarget;
  readonly timeout_payload: TTimeoutPayload;
}

export interface CellNoTimeoutSpec {
  readonly timeout_slot?: undefined;
  readonly timeout_ms?: undefined;
  readonly on_timeout?: undefined;
  readonly timeout_payload?: undefined;
}

export type CellAwaitIoOptions<
  TReplyTarget extends string = string,
  TTimeoutTarget extends string = TReplyTarget,
  TTimeoutPayload = unknown,
> = {
  readonly reply_to: TReplyTarget;
} & (CellTimeoutSpec<TTimeoutTarget, TTimeoutPayload> | CellNoTimeoutSpec);

export type CellAwaitSendOptions<
  TReplyTarget extends string = string,
  TTimeoutTarget extends string = TReplyTarget,
  TTimeoutPayload = unknown,
> = Omit<CellSendOptions, "reply_to"> & {
  readonly reply_to: TReplyTarget;
} & (CellTimeoutSpec<TTimeoutTarget, TTimeoutPayload> | CellNoTimeoutSpec);

export interface CellIoOperationShape {
  readonly req: unknown;
  readonly res: unknown;
}

type CellSendMapDefault = Readonly<Record<string, unknown>>;
type CellIoMapDefault = Readonly<Record<string, Readonly<Record<string, CellIoOperationShape>>>>;

export interface CellContext<
  TMode extends CellMode = "partitioned",
  TState = JcsValue,
  TSelfMsg extends string = string,
  TTaint extends Taint = Taint,
  TSendMap extends CellSendMapDefault = CellSendMapDefault,
  TIoMap extends CellIoMapDefault = CellIoMapDefault,
  TCellId extends string = string,
> {
  readonly ts: number;
  readonly scope_key: string;
  readonly taint: TTaint;
  readonly corr_id: string;
  readonly epoch: number;
  readonly partition_key: string;
  readonly uuid: () => string;
  readonly log: (message: string) => void;
  readonly self: <TMsg extends TSelfMsg>(msg: TMsg) => `${TCellId}.${TMsg}`;
  readonly mutate: TMode extends "stateless" ? never : (nextState: TState) => Effect;
  readonly delete: TMode extends "stateless" ? never : () => Effect;
  readonly send: <TTarget extends keyof TSendMap & string>(target: TTarget, payload: TSendMap[TTarget], opts?: CellSendOptions) => Effect;
  readonly cancel: (cancel_key: string) => Effect;
  readonly cancelSelfCorr: (corr_id?: string) => Effect;
  readonly io: <TResource extends keyof TIoMap & string, TOp extends keyof TIoMap[TResource] & string>(
    resource_id: TResource,
    op: TOp,
    request: TIoMap[TResource][TOp]["req"],
    reply_to: `${TCellId}.${TSelfMsg}`,
  ) => Effect;
  readonly fail: (reason: string) => Effect;
  readonly awaitIo: <
    TResource extends keyof TIoMap & string,
    TOp extends keyof TIoMap[TResource] & string,
    TTimeoutMsg extends TSelfMsg = TSelfMsg,
  >(
    resource_id: TResource,
    op: TOp,
    request: TIoMap[TResource][TOp]["req"],
    opts: CellAwaitIoOptions<`${TCellId}.${TSelfMsg}`, `${TCellId}.${TTimeoutMsg}`, TSendMap[`${TCellId}.${TTimeoutMsg}`]>,
  ) => readonly Effect[];
  readonly awaitSend: <TTarget extends keyof TSendMap & string, TTimeoutMsg extends TSelfMsg = TSelfMsg>(
    target: TTarget,
    payload: TSendMap[TTarget],
    opts: CellAwaitSendOptions<`${TCellId}.${TSelfMsg}`, `${TCellId}.${TTimeoutMsg}`, TSendMap[`${TCellId}.${TTimeoutMsg}`]>,
  ) => readonly Effect[];
  readonly awaitTimeout: <TTimeoutMsg extends TSelfMsg>(
    slot: string,
    delayMs: number,
    on_timeout: `${TCellId}.${TTimeoutMsg}`,
    payload: TSendMap[`${TCellId}.${TTimeoutMsg}`],
  ) => readonly Effect[];
}

export interface ExpectedEffectSpec {
  readonly kind: Effect["kind"];
  readonly target?: string | undefined;
}

export interface CellFixtureTurn<
  TState = JcsValue,
  TMessage extends string = string,
  TPayload = JcsValue,
  TPrefetch extends Readonly<Record<string, { readonly items: readonly unknown[] } | undefined>> = Readonly<
    Record<string, { readonly items: readonly JcsObject[] }>
  >,
> {
  readonly name: string;
  readonly golden: boolean;
  readonly schema_ver?: number | undefined;
  readonly state: TState | null;
  readonly message: TMessage;
  readonly payload: TPayload;
  readonly prefetched?: TPrefetch | undefined;
  readonly taint?: Taint | undefined;
  readonly ts?: number | undefined;
  readonly expect_effects: readonly ExpectedEffectSpec[];
}

export type UpcastStepFn = (value: JcsValue) => JcsValue;

export interface CellTurnHandlerArgs<
  TMode extends CellMode = CellMode,
  TState = JcsValue,
  TPayload = JcsValue,
  TViews extends Readonly<Record<string, CellViewSlot>> = Readonly<Record<string, never>>,
  TCtx extends Pick<CellContext<TMode, TState>, "ts" | "scope_key" | "taint" | "corr_id" | "epoch" | "partition_key"> = CellContext<
    TMode,
    TState
  >,
> {
  readonly state: TMode extends "stateless" ? null : TState | null;
  readonly payload: TPayload;
  readonly views: TViews;
  readonly ctx: TCtx;
}

export interface BuiltCellModule {
  readonly manifest: CellManifest;
  readonly handle: (input: TurnInputEnvelope) => TurnOutputEnvelope;
  readonly fixtures: readonly CellFixtureTurn[];
  readonly upcastState?: ((fromVer: number, state: JcsValue) => JcsValue) | undefined;
  readonly upcastSignal?: ((message: string, fromVer: number, payload: JcsValue) => JcsValue) | undefined;
}
