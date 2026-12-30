import type {
  ChangefeedBundleChangedEntry,
  ChangefeedEntry,
  ChangefeedRowEntry,
  ExternalViewSpec,
  JcsObject,
  JcsValue,
  JournalOutcome,
  LogMode,
  PatchPhase,
  QueryRouteRequest,
  QueryRouteResult,
  RepairResponse,
  SchemaDef,
  SchemaMetaMap,
  SchemaNode,
  ServerHealth,
  ServerRegisterRequest,
  Taint,
  TaintPolicy,
  WireTransport,
} from "@capcli/protocol";
import type { CursorState, WireClient } from "@capcli/wire";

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
  ? { readonly onCheckpoint: CheckpointFn<THandle> }
  : { readonly onCheckpoint?: CheckpointFn<THandle> | undefined };

type LifecycleInput<TKind extends ExtKind, THandle, TId extends string, TCheckpoint extends boolean> = {
  readonly open: () => THandle | Promise<THandle>;
  readonly onBatch: (arg: BatchArg<THandle, TKind, TId>) => void | Promise<void>;
  readonly shutdown?: ((arg: ShutdownArg<THandle>) => void | Promise<void>) | undefined;
} & CheckpointSlot<TCheckpoint, THandle> &
  (TKind extends "view"
    ? {
        readonly onRebuild?: ((arg: RebuildArg<THandle>) => void | Promise<void>) | undefined;
        readonly onBundleChange?: ((arg: BundleChangeArg<THandle>) => BundleChangeDecision | Promise<BundleChangeDecision>) | undefined;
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
    | { readonly key: keyof TRow & string; readonly cursorOf?: ((row: TRow) => string) | undefined }
    | { readonly key?: never; readonly cursorOf: (row: TRow) => string }
  );

type ContractViewBase<THandle> = {
  readonly doc?: string | undefined;
  readonly taint_policy?: TaintPolicy | undefined;
  readonly query: (arg: QueryArg<THandle, JcsObject>) => ViewQueryOutput<JcsObject> | Promise<ViewQueryOutput<JcsObject>>;
} & (
  | { readonly key: string; readonly cursorOf?: ((row: JcsObject) => string) | undefined }
  | { readonly key?: never; readonly cursorOf: (row: JcsObject) => string }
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
  readonly onBatch: (arg: BatchArg<unknown, ExtKind, string>) => void | Promise<void>;
  readonly onRebuild?: ((arg: RebuildArg<unknown>) => void | Promise<void>) | undefined;
  readonly onBundleChange?: ((arg: BundleChangeArg<unknown>) => BundleChangeDecision | Promise<BundleChangeDecision>) | undefined;
  readonly onCheckpoint?: CheckpointFn<unknown> | undefined;
  readonly shutdown?: ((arg: ShutdownArg<unknown>) => void | Promise<void>) | undefined;
}

export interface ResolvedViewDef {
  readonly name: string;
  readonly doc: string;
  readonly taint_policy: TaintPolicy;
  readonly params: SchemaNode;
  readonly row: SchemaNode;
  readonly key?: string | undefined;
  readonly cursorOf?: ((row: JcsObject) => string) | undefined;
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

export interface ViewPhase {
  readonly has_doc: boolean;
  readonly has_mode: boolean;
  readonly has_source: boolean;
  readonly has_limits: boolean;
  readonly has_lifecycle: boolean;
  readonly has_views: boolean;
  readonly checkpoint: boolean;
}

export type InitialViewPhase = {
  readonly has_doc: false;
  readonly has_mode: false;
  readonly has_source: false;
  readonly has_limits: false;
  readonly has_lifecycle: false;
  readonly has_views: false;
  readonly checkpoint: false;
};

type HasCheckpoint<TLimits> = TLimits extends { readonly checkpoint_every_ops: number }
  ? true
  : TLimits extends { readonly checkpoint_every_ms: number }
    ? true
    : false;

type ViewComplete<TPhase extends ViewPhase> = TPhase["has_doc"] extends true
  ? TPhase["has_mode"] extends true
    ? TPhase["has_source"] extends true
      ? TPhase["has_lifecycle"] extends true
        ? TPhase["has_views"] extends true
          ? true
          : false
        : false
      : false
    : false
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

export type SinkPhase = Pick<ViewPhase, "has_doc" | "has_source" | "has_limits" | "has_lifecycle" | "checkpoint">;

export type InitialSinkPhase = Pick<InitialViewPhase, "has_doc" | "has_source" | "has_limits" | "has_lifecycle" | "checkpoint">;

type SinkComplete<TPhase extends SinkPhase> = TPhase["has_doc"] extends true
  ? TPhase["has_source"] extends true
    ? TPhase["has_lifecycle"] extends true
      ? true
      : false
    : false
  : false;

type SourceFor<TKind extends ExtKind> = TKind extends "view" ? ViewSourceInput : SinkSourceInput;
type LimitsFor<TKind extends ExtKind> = TKind extends "view" ? ViewLimitsInput : SinkLimitsInput;
type SpecFor<TKind extends ExtKind, TId extends string, THandle> = TKind extends "view"
  ? ViewExtensionSpec<TId, THandle>
  : SinkExtensionSpec<TId, THandle>;
type CompleteFor<TKind extends ExtKind, TPhase> = TKind extends "view"
  ? TPhase extends ViewPhase
    ? ViewComplete<TPhase>
    : false
  : TPhase extends SinkPhase
    ? SinkComplete<TPhase>
    : false;
type WhenFalse<TFlag, TFn> = TFlag extends false ? TFn : never;
type LifecycleGate<TKind extends ExtKind, TPhase extends ViewPhase | SinkPhase, TFn> = TPhase["has_source"] extends true
  ? TPhase["has_lifecycle"] extends false
    ? TKind extends "view"
      ? TPhase extends { readonly has_mode: true }
        ? TFn
        : never
      : TFn
    : never
  : never;

interface ViewOnlySlots<TId extends string, THandle, TPhase extends ViewPhase> {
  readonly mode: WhenFalse<
    TPhase["has_mode"],
    (mode: LogMode) => NextBuilder<"view", TId, THandle, PatchPhase<TPhase, { readonly has_mode: true }>>
  >;
  readonly views: TPhase["has_lifecycle"] extends true
    ? WhenFalse<TPhase["has_views"], ViewsFn<THandle, NextBuilder<"view", TId, THandle, PatchPhase<TPhase, { readonly has_views: true }>>>>
    : never;
}

type ExtraSlotsFor<TKind extends ExtKind, TId extends string, THandle, TPhase> = TKind extends "view"
  ? TPhase extends ViewPhase
    ? ViewOnlySlots<TId, THandle, TPhase>
    : never
  : Record<never, never>;

type NextBuilder<TKind extends ExtKind, TId extends string, THandle, TPhase extends ViewPhase | SinkPhase> = ExtensionBuilderCore<
  TKind,
  TId,
  THandle,
  TPhase
> &
  ExtraSlotsFor<TKind, TId, THandle, TPhase>;

interface ExtensionBuilderCore<TKind extends ExtKind, TId extends string, THandle, TPhase extends ViewPhase | SinkPhase> {
  readonly doc: WhenFalse<
    TPhase["has_doc"],
    (text: string) => NextBuilder<TKind, TId, THandle, PatchPhase<TPhase, { readonly has_doc: true }>>
  >;
  readonly source: WhenFalse<
    TPhase["has_source"],
    (input: SourceFor<TKind>) => NextBuilder<TKind, TId, THandle, PatchPhase<TPhase, { readonly has_source: true }>>
  >;
  readonly limits: WhenFalse<
    TPhase["has_limits"],
    TPhase["has_lifecycle"] extends false
      ? <TLimits extends LimitsFor<TKind>>(
          limits: TLimits,
        ) => NextBuilder<
          TKind,
          TId,
          THandle,
          PatchPhase<TPhase, { readonly has_limits: true; readonly checkpoint: HasCheckpoint<TLimits> }>
        >
      : never
  >;
  readonly lifecycle: LifecycleGate<
    TKind,
    TPhase,
    <TNextHandle>(
      input: LifecycleInput<TKind, TNextHandle, TId, TPhase["checkpoint"]>,
    ) => NextBuilder<TKind, TId, TNextHandle, PatchPhase<TPhase, { readonly has_lifecycle: true }>>
  >;
  readonly build: CompleteFor<TKind, TPhase> extends true ? () => SpecFor<TKind, TId, THandle> : never;
}

export type ViewExtensionBuilder<TId extends string, THandle, TPhase extends ViewPhase> = NextBuilder<"view", TId, THandle, TPhase>;

export type SinkExtensionBuilder<TId extends string, THandle, TPhase extends SinkPhase> = NextBuilder<"sink", TId, THandle, TPhase>;

export interface QueryState {
  readonly rebuilding: boolean;
  readonly high_water_commit_seq: number;
  readonly degraded: boolean;
  readonly quarantined_count: number;
  readonly stale_snapshot: boolean;
}

export interface StepResult {
  readonly entries: number;
  readonly after_seq: number;
  readonly high_water_commit_seq: number;
  readonly rebuilt: boolean;
  readonly halted: boolean;
}

export interface RunExtensionOptions {
  readonly transport: WireTransport;
  readonly client?: WireClient | undefined;
  readonly auto_poll?: boolean | undefined;
  readonly heartbeat_every_polls?: number | undefined;
  readonly now: () => number;
  readonly clearQuarantine?: (() => Promise<void>) | undefined;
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

export type PushRowInput = Partial<
  Pick<
    ChangefeedRowEntry,
    "cell_type" | "partition_key" | "scope_key" | "taint" | "deleted_at" | "ctx_ts" | "post_state" | "meta" | "schema_ver" | "state_epoch"
  >
> & { readonly outcome?: JournalOutcome | undefined };

export type PushBundleChangedInput = Pick<ChangefeedBundleChangedEntry, "to_sha"> &
  Partial<Pick<ChangefeedBundleChangedEntry, "from_sha" | "direction" | "schema_hash">>;

export type RegistrationRecord = Omit<ServerRegisterRequest, "kind"> & { readonly kind: string };

export interface JournalPushControls {
  readonly pushRows: (rows: readonly PushRowInput[]) => number;
  readonly pushBundleChanged: (change: PushBundleChangedInput) => number;
  readonly expireCursorBefore: (seq: number) => void;
  readonly pushPoison: (row?: PushRowInput) => number;
}

export interface MemoryWireTransport extends WireTransport, JournalPushControls {
  readonly commitSeq: () => number;
  readonly cursorText: () => string | null;
  readonly seedCursor: (text: string | null) => void;
  readonly quarantineLines: () => readonly string[];
  readonly clearQuarantine: () => Promise<void>;
  readonly registrations: () => readonly RegistrationRecord[];
  readonly requestMethods: () => readonly string[];
  readonly serveCount: () => number;
  readonly sleepCalls: () => readonly number[];
  readonly releaseSleepers: () => void;
  readonly gateSnapshot: () => () => void;
  readonly snapshotCalls: () => number;
  readonly tailCalls: () => number;
}

export interface HarnessQueryOptions extends Pick<QueryCtx, "cursor" | "max_taint" | "min_commit_seq"> {
  readonly scope_key?: string | undefined;
  readonly limit?: number | undefined;
}

export interface MemoryTransportOptions {
  readonly manual_sleep?: boolean | undefined;
}

export interface TestExtensionOptions {
  readonly transport?: MemoryWireTransport | undefined;
  readonly manual_sleep?: boolean | undefined;
  readonly auto_poll?: boolean | undefined;
  readonly heartbeat_every_polls?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export interface ExtensionHarness extends JournalPushControls {
  readonly transport: MemoryWireTransport;
  readonly runner: () => ExtensionRunner;
  readonly step: () => Promise<StepResult>;
  readonly catchUp: () => Promise<StepResult>;
  readonly query: (view: string, params: JcsObject, opts?: HarnessQueryOptions) => Promise<QueryRouteResult>;
  readonly health: () => ServerHealth;
  readonly cursor: () => CursorState;
  readonly checkpointCount: () => number;
  readonly assertNoCrossScopeLeak: (view: string, params: JcsObject, scopeA: string, scopeB: string) => Promise<void>;
  readonly assertTaintWall: (view: string, params: JcsObject, opts?: HarnessQueryOptions) => Promise<void>;
  readonly assertCleanOnlyEvictsOnTaintFlip: (input: {
    readonly view: string;
    readonly params: JcsObject;
    readonly row: PushRowInput;
    readonly untrusted_state?: JcsValue | null | undefined;
  }) => Promise<void>;
  readonly assertCheckpointFired: (min?: number) => void;
  readonly assertQuarantined: (min?: number) => void;
  readonly repair: (opts?: { readonly drop_poison?: boolean | undefined }) => Promise<RepairResponse>;
  readonly simulateCrashAndRebuild: () => Promise<ExtensionRunner>;
  readonly stop: () => Promise<void>;
}
