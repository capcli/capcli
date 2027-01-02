import type {
  ChangefeedBundleChangedEntry,
  ChangefeedEntry,
  ExternalViewSpec,
  JcsObject,
  JournalOutcome,
  LogMode,
  QueryRouteRequest,
  QueryRouteResult,
  RepairResponse,
  SchemaDef,
  SchemaMetaMap,
  SchemaNode,
  ServerHealth,
  Taint,
  TaintPolicy,
  WireTransport,
} from "@capcli/protocol";
import type { ChangefeedPollResult, CursorState, WireClient } from "@capcli/wire";

export type ExtKind = "view" | "sink";
export type PoisonMode = "retry" | "quarantine" | "halt";
export type StartFrom = "beginning" | "latest";
export type BundleChangeDecision = "rebuild" | "noop";
export type RebuildReason = "bootstrap" | "bundle_changed" | "repair" | "cursor_expired";

export interface ExtCursor {
  readonly to_seq: number;
  readonly after_seq: number;
  readonly bundle_sha: string | null;
}

export interface SourceInputBase {
  readonly outcomes?: readonly JournalOutcome[] | undefined;
  readonly cells?: readonly string[] | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly meta?: SchemaMetaMap | undefined;
  readonly batch_size?: number | undefined;
  readonly poll_ms?: number | undefined;
}

type PoisonSlot =
  | { readonly poison: "retry"; readonly max_retries: number }
  | { readonly poison?: "quarantine" | "halt" | undefined; readonly max_retries?: never };

export type ViewSourceInput = SourceInputBase & PoisonSlot;

export type SinkSourceInput = SourceInputBase & { readonly start_from?: StartFrom | undefined } & PoisonSlot;

export interface ResolvedSource {
  readonly outcomes: readonly JournalOutcome[];
  readonly cells: readonly string[];
  readonly scopes: readonly string[];
  readonly meta?: SchemaMetaMap | undefined;
  readonly batch_size: number;
  readonly poll_ms: number;
  readonly poison: PoisonMode;
  readonly max_retries?: number | undefined;
  readonly start_from: StartFrom;
}

export interface ViewLimitsInput {
  readonly max_query_ms?: number | undefined;
  readonly max_view_rows?: number | undefined;
  readonly checkpoint_every_ops?: number | undefined;
  readonly checkpoint_every_ms?: number | undefined;
}

export interface SinkLimitsInput {
  readonly checkpoint_every_ops?: number | undefined;
  readonly checkpoint_every_ms?: number | undefined;
}

export interface ResolvedLimits {
  readonly max_query_ms: number;
  readonly max_view_rows: number;
  readonly checkpoint_every_ops?: number | undefined;
  readonly checkpoint_every_ms?: number | undefined;
}

export interface BatchArg<THandle, TKind extends ExtKind = ExtKind, TId extends string = string> {
  readonly handle: THandle;
  readonly entries: readonly ChangefeedEntry[];
  readonly from_seq: number;
  readonly to_seq: number;
  readonly idempotency_key: `${TKind}:${TId}:${number}-${number}`;
  readonly snapshot: boolean;
}

export interface CheckpointArg<THandle> {
  readonly handle: THandle;
  readonly cursor: ExtCursor;
  readonly ops: number;
  readonly high_water_commit_seq: number;
}

export interface RebuildArg<THandle> {
  readonly handle: THandle;
  readonly reason: RebuildReason;
}

export interface BundleChangeArg<THandle> {
  readonly handle: THandle;
  readonly change: ChangefeedBundleChangedEntry;
  readonly cursor: ExtCursor;
}

export interface ShutdownArg<THandle> {
  readonly handle: THandle;
}

export type CheckpointFn<THandle> = (arg: CheckpointArg<THandle>) => void | Promise<void>;

type CheckpointSlot<TCheckpoint extends boolean, THandle> = TCheckpoint extends true
  ? { readonly on_checkpoint: CheckpointFn<THandle> }
  : { readonly on_checkpoint?: CheckpointFn<THandle> | undefined };

type LifecycleInput<TKind extends ExtKind, THandle, TId extends string, TCheckpoint extends boolean> = {
  readonly open: () => THandle | Promise<THandle>;
  readonly on_batch: (arg: BatchArg<THandle, TKind, TId>) => void | Promise<void>;
  readonly shutdown?: ((arg: ShutdownArg<THandle>) => void | Promise<void>) | undefined;
} & CheckpointSlot<TCheckpoint, THandle> &
  (TKind extends "view"
    ? {
        readonly on_rebuild?: ((arg: RebuildArg<THandle>) => void | Promise<void>) | undefined;
        readonly on_bundle_change?: ((arg: BundleChangeArg<THandle>) => BundleChangeDecision | Promise<BundleChangeDecision>) | undefined;
      }
    : Record<never, never>);

export type ViewLifecycleInput<THandle, TId extends string = string, TCheckpoint extends boolean = false> = LifecycleInput<
  "view",
  THandle,
  TId,
  TCheckpoint
>;

export type SinkLifecycleInput<THandle, TId extends string = string, TCheckpoint extends boolean = false> = LifecycleInput<
  "sink",
  THandle,
  TId,
  TCheckpoint
>;

export interface QueryCtx extends Pick<QueryRouteRequest, "provider" | "view" | "cursor" | "min_commit_seq" | "max_taint"> {
  readonly scope_key: string;
  readonly limit: number;
  readonly fetch_limit: number;
  readonly high_water_commit_seq: number;
}

export interface ViewQueryOutput<TRow> {
  readonly items: readonly TRow[];
  readonly taint?: Taint | undefined;
  readonly next_cursor?: string | null | undefined;
}

export interface QueryArg<THandle, TParams> {
  readonly handle: THandle;
  readonly params: TParams;
  readonly ctx: QueryCtx;
}

type ViewDefBase<THandle, TParams, TRow> = {
  readonly doc: string;
  readonly taint_policy?: TaintPolicy | undefined;
  readonly params: SchemaDef<TParams>;
  readonly row: SchemaDef<TRow>;
  readonly query: (arg: QueryArg<THandle, TParams>) => ViewQueryOutput<TRow> | Promise<ViewQueryOutput<TRow>>;
};

export type ViewDefInput<THandle, TParams, TRow> = ViewDefBase<THandle, TParams, TRow> &
  (
    | { readonly key: keyof TRow & string; readonly cursor_of?: ((row: TRow) => string) | undefined }
    | { readonly key?: never; readonly cursor_of: (row: TRow) => string }
  );

type ContractViewBase<THandle> = {
  readonly doc?: string | undefined;
  readonly taint_policy?: TaintPolicy | undefined;
  readonly query: (arg: QueryArg<THandle, JcsObject>) => ViewQueryOutput<JcsObject> | Promise<ViewQueryOutput<JcsObject>>;
} & (
  | { readonly key: string; readonly cursor_of?: ((row: JcsObject) => string) | undefined }
  | { readonly key?: never; readonly cursor_of: (row: JcsObject) => string }
);

export type ContractViewDef<THandle> = ContractViewBase<THandle> & { readonly contract: ExternalViewSpec };

export type FromContractOptions<THandle> = ContractViewBase<THandle>;

export type ViewDefSlot<THandle, TDef> = TDef extends ContractViewDef<THandle>
  ? ContractViewDef<THandle>
  : TDef extends { readonly params: SchemaDef<infer TParams>; readonly row: SchemaDef<infer TRow> }
    ? ViewDefInput<THandle, TParams, TRow>
    : never;

export interface ErasedLifecycle {
  readonly open: () => unknown | Promise<unknown>;
  readonly on_batch: (arg: BatchArg<unknown, ExtKind, string>) => void | Promise<void>;
  readonly on_rebuild?: ((arg: RebuildArg<unknown>) => void | Promise<void>) | undefined;
  readonly on_bundle_change?: ((arg: BundleChangeArg<unknown>) => BundleChangeDecision | Promise<BundleChangeDecision>) | undefined;
  readonly on_checkpoint?: CheckpointFn<unknown> | undefined;
  readonly shutdown?: ((arg: ShutdownArg<unknown>) => void | Promise<void>) | undefined;
}

export interface ResolvedViewDef {
  readonly name: string;
  readonly doc: string;
  readonly taint_policy: TaintPolicy;
  readonly params: SchemaNode;
  readonly row: SchemaNode;
  readonly key?: string | undefined;
  readonly cursor_of?: ((row: JcsObject) => string) | undefined;
  readonly query: (arg: QueryArg<unknown, JcsObject>) => ViewQueryOutput<JcsObject> | Promise<ViewQueryOutput<JcsObject>>;
  readonly contract?: ExternalViewSpec | undefined;
}

interface ExtensionSpecBase<TId extends string, THandle> {
  readonly id: TId;
  readonly doc: string;
  readonly source: ResolvedSource;
  readonly limits: ResolvedLimits;
  readonly lifecycle: ErasedLifecycle;
  readonly _handle?: (() => THandle) | undefined;
}

export interface ViewExtensionSpec<TId extends string = string, THandle = unknown> extends ExtensionSpecBase<TId, THandle> {
  readonly kind: "view";
  readonly mode: LogMode;
  readonly views: Readonly<Record<string, ResolvedViewDef>>;
  readonly view_names: readonly string[];
}

export interface SinkExtensionSpec<TId extends string = string, THandle = unknown> extends ExtensionSpecBase<TId, THandle> {
  readonly kind: "sink";
}

export type ExtensionSpec<TId extends string = string, THandle = unknown> =
  | ViewExtensionSpec<TId, THandle>
  | SinkExtensionSpec<TId, THandle>;

type HasCheckpoint<TLimits> = TLimits extends { readonly checkpoint_every_ops: number }
  ? true
  : TLimits extends { readonly checkpoint_every_ms: number }
    ? true
    : false;

export interface ViewDefiner<THandle> {
  <TParams, TRow>(def: ViewDefInput<THandle, TParams, TRow>): ViewDefInput<THandle, TParams, TRow>;
  (def: ContractViewDef<THandle>): ContractViewDef<THandle>;
}

export interface ViewsFn<THandle, TNext> {
  <K extends string, TParams, TRow>(views: K extends never ? never : Readonly<Record<K, ViewDefInput<THandle, TParams, TRow>>>): TNext;
  <K extends string>(views: K extends never ? never : Readonly<Record<K, ContractViewDef<THandle>>>): TNext;
  <const TViews extends { readonly [K in keyof TViews]: ViewDefSlot<THandle, TViews[K]> }>(
    views: TViews & (keyof TViews extends never ? never : Readonly<Record<never, never>>),
  ): TNext;
  <const TViews extends { readonly [K in keyof TViews]: ViewDefSlot<THandle, TViews[K]> }>(
    define: (view: ViewDefiner<THandle>) => TViews & (keyof TViews extends never ? never : Readonly<Record<never, never>>),
  ): TNext;
}

export interface ViewDocStep<TId extends string> {
  readonly doc: (text: string) => ViewModeStep<TId>;
}
export interface ViewModeStep<TId extends string> {
  readonly mode: (mode: LogMode) => ViewSourceStep<TId>;
}
export interface ViewSourceStep<TId extends string> {
  readonly source: (input: ViewSourceInput) => ViewLimitsStep<TId>;
}
export interface ViewLimitsStep<TId extends string> {
  readonly limits: <TLimits extends ViewLimitsInput>(limits: TLimits) => ViewLifecycleStep<TId, HasCheckpoint<TLimits>>;
  readonly lifecycle: <THandle>(input: ViewLifecycleInput<THandle, TId, false>) => ViewViewsStep<TId, THandle>;
}
export interface ViewLifecycleStep<TId extends string, TCheckpoint extends boolean> {
  readonly lifecycle: <THandle>(input: ViewLifecycleInput<THandle, TId, TCheckpoint>) => ViewViewsStep<TId, THandle>;
}
export interface ViewViewsStep<TId extends string, THandle> {
  readonly views: ViewsFn<THandle, ViewBuildStep<TId, THandle>>;
}
export interface ViewBuildStep<TId extends string, THandle> {
  readonly build: () => ViewExtensionSpec<TId, THandle>;
}
export interface SinkDocStep<TId extends string> {
  readonly doc: (text: string) => SinkSourceStep<TId>;
}
export interface SinkSourceStep<TId extends string> {
  readonly source: (input: SinkSourceInput) => SinkLimitsStep<TId>;
}
export interface SinkLimitsStep<TId extends string> {
  readonly limits: <TLimits extends SinkLimitsInput>(limits: TLimits) => SinkLifecycleStep<TId, HasCheckpoint<TLimits>>;
  readonly lifecycle: <THandle>(input: SinkLifecycleInput<THandle, TId, false>) => SinkBuildStep<TId, THandle>;
}
export interface SinkLifecycleStep<TId extends string, TCheckpoint extends boolean> {
  readonly lifecycle: <THandle>(input: SinkLifecycleInput<THandle, TId, TCheckpoint>) => SinkBuildStep<TId, THandle>;
}
export interface SinkBuildStep<TId extends string, THandle> {
  readonly build: () => SinkExtensionSpec<TId, THandle>;
}

export interface QueryState {
  readonly rebuilding: boolean;
  readonly high_water_commit_seq: number;
  readonly degraded: boolean;
  readonly quarantined_count: number;
  readonly stale_snapshot: boolean;
}

export type StepResult = Omit<ChangefeedPollResult, "steps">;

export interface RunExtensionOptions {
  readonly transport: WireTransport;
  readonly client?: WireClient | undefined;
  readonly auto_poll?: boolean | undefined;
  readonly heartbeat_every_polls?: number | undefined;
  readonly now: () => number;
  readonly clear_quarantine?: (() => Promise<void>) | undefined;
}

export interface ExtensionRunner {
  readonly id: string;
  readonly kind: ExtKind;
  readonly health: () => ServerHealth;
  readonly cursor: () => CursorState;
  readonly rebuilding: () => boolean;
  readonly query: (req: QueryRouteRequest) => Promise<QueryRouteResult>;
  readonly repair: (opts?: { readonly drop_poison?: boolean | undefined }) => Promise<RepairResponse>;
  readonly step: () => Promise<StepResult>;
  readonly catchUp: () => Promise<StepResult>;
  readonly stop: () => Promise<void>;
}

export interface RunnerState {
  handle: unknown;
  cursor: CursorState;
  knownHighWater: number;
  rebuilding: boolean;
  degraded: boolean;
  ok: boolean;
  halted: boolean;
  stopped: boolean;
  quarantinedCount: number;
  opsSinceCheckpoint: number;
  lastCheckpointAtMs: number;
  pollsSinceHeartbeat: number;
  lastSchemaHash: string | null;
  seenClean: Set<string>;
  waiters: Set<() => void>;
  pendingRebuildReason: RebuildReason;
  pendingBundleSchemaHash: string | undefined;
  rebuildCompletePending: boolean;
  sinkLatestExpired: boolean;
  expirySnapshotEntries: number;
}
