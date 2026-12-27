import type {
  ChangefeedBundleChangedEntry,
  ChangefeedEntry,
  ChangefeedRowEntry,
  ExternalViewSpec,
  JcsObject,
  JcsValue,
  JournalOutcome,
  LogMode,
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
  readonly toSeq: number;
  readonly after_seq: number;
  readonly bundle_sha: string | null;
}

export interface SourceInputBase {
  readonly outcomes?: readonly JournalOutcome[] | undefined;
  readonly cells?: readonly string[] | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly meta?: SchemaMetaMap | undefined;
  readonly batchSize?: number | undefined;
  readonly pollMs?: number | undefined;
}

type PoisonSlot =
  | { readonly poison: "retry"; readonly maxRetries: number }
  | { readonly poison?: "quarantine" | "halt" | undefined; readonly maxRetries?: never };

export type ViewSourceInput = SourceInputBase & PoisonSlot;

export type SinkSourceInput = SourceInputBase & { readonly startFrom?: StartFrom | undefined } & PoisonSlot;

export type SourceInput = SinkSourceInput;

export interface ResolvedSource {
  readonly outcomes: readonly JournalOutcome[];
  readonly cells: readonly string[];
  readonly scopes: readonly string[];
  readonly meta?: SchemaMetaMap | undefined;
  readonly batchSize: number;
  readonly pollMs: number;
  readonly poison: PoisonMode;
  readonly maxRetries?: number | undefined;
  readonly startFrom: StartFrom;
}

export interface ViewLimitsInput {
  readonly maxQueryMs?: number | undefined;
  readonly maxViewRows?: number | undefined;
  readonly checkpointEveryOps?: number | undefined;
  readonly checkpointEveryMs?: number | undefined;
}

export interface SinkLimitsInput {
  readonly checkpointEveryOps?: number | undefined;
  readonly checkpointEveryMs?: number | undefined;
}

export interface ResolvedLimits {
  readonly maxQueryMs: number;
  readonly maxViewRows: number;
  readonly checkpointEveryOps?: number | undefined;
  readonly checkpointEveryMs?: number | undefined;
}

export interface BatchArg<THandle, TKind extends ExtKind = ExtKind, TId extends string = string> {
  readonly handle: THandle;
  readonly entries: readonly ChangefeedEntry[];
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly idempotencyKey: `${TKind}:${TId}:${number}-${number}`;
  readonly snapshot: boolean;
}

export interface CheckpointArg<THandle> {
  readonly handle: THandle;
  readonly cursor: ExtCursor;
  readonly ops: number;
  readonly highWaterCommitSeq: number;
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

export type ViewLifecycleInput<THandle, TId extends string = string, TCheckpoint extends boolean = false> = {
  readonly open: () => THandle | Promise<THandle>;
  readonly onBatch: (arg: BatchArg<THandle, "view", TId>) => void | Promise<void>;
  readonly onRebuild?: ((arg: RebuildArg<THandle>) => void | Promise<void>) | undefined;
  readonly onBundleChange?: ((arg: BundleChangeArg<THandle>) => BundleChangeDecision | Promise<BundleChangeDecision>) | undefined;
  readonly shutdown?: ((arg: ShutdownArg<THandle>) => void | Promise<void>) | undefined;
} & CheckpointSlot<TCheckpoint, THandle>;

export type SinkLifecycleInput<THandle, TId extends string = string, TCheckpoint extends boolean = false> = {
  readonly open: () => THandle | Promise<THandle>;
  readonly onBatch: (arg: BatchArg<THandle, "sink", TId>) => void | Promise<void>;
  readonly shutdown?: ((arg: ShutdownArg<THandle>) => void | Promise<void>) | undefined;
} & CheckpointSlot<TCheckpoint, THandle>;

export interface QueryCtx {
  readonly provider: string;
  readonly view: string;
  readonly scopeKey: string;
  readonly cursor?: string | undefined;
  readonly limit: number;
  readonly fetchLimit: number;
  readonly minCommitSeq?: number | undefined;
  readonly maxTaint?: Taint | undefined;
  readonly highWaterCommitSeq: number;
}

export interface ViewQueryOutput<TRow> {
  readonly items: readonly TRow[];
  readonly taint?: Taint | undefined;
  readonly nextCursor?: string | null | undefined;
}

export interface QueryArg<THandle, TParams> {
  readonly handle: THandle;
  readonly params: TParams;
  readonly ctx: QueryCtx;
}

type ViewDefBase<THandle, TParams, TRow> = {
  readonly doc: string;
  readonly taintPolicy?: TaintPolicy | undefined;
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
  readonly taintPolicy?: TaintPolicy | undefined;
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
  readonly taintPolicy: TaintPolicy;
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
  readonly viewNames: readonly string[];
}

export interface SinkExtensionSpec<TId extends string = string, THandle = unknown> extends ExtensionSpecBase<TId, THandle> {
  readonly kind: "sink";
}

export type ExtensionSpec<TId extends string = string, THandle = unknown> =
  | ViewExtensionSpec<TId, THandle>
  | SinkExtensionSpec<TId, THandle>;

export interface ViewPhase {
  readonly hasDoc: boolean;
  readonly hasMode: boolean;
  readonly hasSource: boolean;
  readonly hasLimits: boolean;
  readonly hasLifecycle: boolean;
  readonly hasViews: boolean;
  readonly checkpoint: boolean;
}

export type InitialViewPhase = {
  readonly hasDoc: false;
  readonly hasMode: false;
  readonly hasSource: false;
  readonly hasLimits: false;
  readonly hasLifecycle: false;
  readonly hasViews: false;
  readonly checkpoint: false;
};

type SetViewPhase<TPhase extends ViewPhase, TPatch extends Partial<ViewPhase>> = {
  readonly hasDoc: TPatch["hasDoc"] extends boolean ? TPatch["hasDoc"] : TPhase["hasDoc"];
  readonly hasMode: TPatch["hasMode"] extends boolean ? TPatch["hasMode"] : TPhase["hasMode"];
  readonly hasSource: TPatch["hasSource"] extends boolean ? TPatch["hasSource"] : TPhase["hasSource"];
  readonly hasLimits: TPatch["hasLimits"] extends boolean ? TPatch["hasLimits"] : TPhase["hasLimits"];
  readonly hasLifecycle: TPatch["hasLifecycle"] extends boolean ? TPatch["hasLifecycle"] : TPhase["hasLifecycle"];
  readonly hasViews: TPatch["hasViews"] extends boolean ? TPatch["hasViews"] : TPhase["hasViews"];
  readonly checkpoint: TPatch["checkpoint"] extends boolean ? TPatch["checkpoint"] : TPhase["checkpoint"];
};

type HasCheckpoint<TLimits> = TLimits extends { readonly checkpointEveryOps: number }
  ? true
  : TLimits extends { readonly checkpointEveryMs: number }
    ? true
    : false;

type ViewComplete<TPhase extends ViewPhase> = TPhase["hasDoc"] extends true
  ? TPhase["hasMode"] extends true
    ? TPhase["hasSource"] extends true
      ? TPhase["hasLifecycle"] extends true
        ? TPhase["hasViews"] extends true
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

export interface ViewExtensionBuilder<TId extends string, THandle, TPhase extends ViewPhase> {
  readonly doc: TPhase["hasDoc"] extends false
    ? (text: string) => ViewExtensionBuilder<TId, THandle, SetViewPhase<TPhase, { readonly hasDoc: true }>>
    : never;
  readonly mode: TPhase["hasMode"] extends false
    ? (mode: LogMode) => ViewExtensionBuilder<TId, THandle, SetViewPhase<TPhase, { readonly hasMode: true }>>
    : never;
  readonly source: TPhase["hasSource"] extends false
    ? (input: ViewSourceInput) => ViewExtensionBuilder<TId, THandle, SetViewPhase<TPhase, { readonly hasSource: true }>>
    : never;
  readonly limits: TPhase["hasLimits"] extends false
    ? TPhase["hasLifecycle"] extends false
      ? <TLimits extends ViewLimitsInput>(
          limits: TLimits,
        ) => ViewExtensionBuilder<
          TId,
          THandle,
          SetViewPhase<TPhase, { readonly hasLimits: true; readonly checkpoint: HasCheckpoint<TLimits> }>
        >
      : never
    : never;
  readonly lifecycle: TPhase["hasSource"] extends true
    ? TPhase["hasMode"] extends true
      ? TPhase["hasLifecycle"] extends false
        ? <TNextHandle>(
            input: ViewLifecycleInput<TNextHandle, TId, TPhase["checkpoint"]>,
          ) => ViewExtensionBuilder<TId, TNextHandle, SetViewPhase<TPhase, { readonly hasLifecycle: true }>>
        : never
      : never
    : never;
  readonly views: TPhase["hasLifecycle"] extends true
    ? TPhase["hasViews"] extends false
      ? ViewsFn<THandle, ViewExtensionBuilder<TId, THandle, SetViewPhase<TPhase, { readonly hasViews: true }>>>
      : never
    : never;
  readonly build: ViewComplete<TPhase> extends true ? () => ViewExtensionSpec<TId, THandle> : never;
}

export interface SinkPhase {
  readonly hasDoc: boolean;
  readonly hasSource: boolean;
  readonly hasLimits: boolean;
  readonly hasLifecycle: boolean;
  readonly checkpoint: boolean;
}

export type InitialSinkPhase = {
  readonly hasDoc: false;
  readonly hasSource: false;
  readonly hasLimits: false;
  readonly hasLifecycle: false;
  readonly checkpoint: false;
};

type SetSinkPhase<TPhase extends SinkPhase, TPatch extends Partial<SinkPhase>> = {
  readonly hasDoc: TPatch["hasDoc"] extends boolean ? TPatch["hasDoc"] : TPhase["hasDoc"];
  readonly hasSource: TPatch["hasSource"] extends boolean ? TPatch["hasSource"] : TPhase["hasSource"];
  readonly hasLimits: TPatch["hasLimits"] extends boolean ? TPatch["hasLimits"] : TPhase["hasLimits"];
  readonly hasLifecycle: TPatch["hasLifecycle"] extends boolean ? TPatch["hasLifecycle"] : TPhase["hasLifecycle"];
  readonly checkpoint: TPatch["checkpoint"] extends boolean ? TPatch["checkpoint"] : TPhase["checkpoint"];
};

type SinkComplete<TPhase extends SinkPhase> = TPhase["hasDoc"] extends true
  ? TPhase["hasSource"] extends true
    ? TPhase["hasLifecycle"] extends true
      ? true
      : false
    : false
  : false;

export interface SinkExtensionBuilder<TId extends string, THandle, TPhase extends SinkPhase> {
  readonly doc: TPhase["hasDoc"] extends false
    ? (text: string) => SinkExtensionBuilder<TId, THandle, SetSinkPhase<TPhase, { readonly hasDoc: true }>>
    : never;
  readonly source: TPhase["hasSource"] extends false
    ? (input: SinkSourceInput) => SinkExtensionBuilder<TId, THandle, SetSinkPhase<TPhase, { readonly hasSource: true }>>
    : never;
  readonly limits: TPhase["hasLimits"] extends false
    ? TPhase["hasLifecycle"] extends false
      ? <TLimits extends SinkLimitsInput>(
          limits: TLimits,
        ) => SinkExtensionBuilder<
          TId,
          THandle,
          SetSinkPhase<TPhase, { readonly hasLimits: true; readonly checkpoint: HasCheckpoint<TLimits> }>
        >
      : never
    : never;
  readonly lifecycle: TPhase["hasSource"] extends true
    ? TPhase["hasLifecycle"] extends false
      ? <TNextHandle>(
          input: SinkLifecycleInput<TNextHandle, TId, TPhase["checkpoint"]>,
        ) => SinkExtensionBuilder<TId, TNextHandle, SetSinkPhase<TPhase, { readonly hasLifecycle: true }>>
      : never
    : never;
  readonly build: SinkComplete<TPhase> extends true ? () => SinkExtensionSpec<TId, THandle> : never;
}

export interface QueryState {
  readonly rebuilding: boolean;
  readonly highWaterCommitSeq: number;
  readonly degraded: boolean;
  readonly quarantinedCount: number;
  readonly staleSnapshot: boolean;
}

export interface StepResult {
  readonly entries: number;
  readonly afterSeq: number;
  readonly highWaterCommitSeq: number;
  readonly rebuilt: boolean;
  readonly halted: boolean;
}

export interface RunExtensionOptions {
  readonly transport: WireTransport;
  readonly client?: WireClient | undefined;
  readonly autoPoll?: boolean | undefined;
  readonly heartbeatEveryPolls?: number | undefined;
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

export interface MemoryWireTransport extends WireTransport {
  readonly pushRows: (rows: readonly PushRowInput[]) => number;
  readonly pushBundleChanged: (change: PushBundleChangedInput) => number;
  readonly expireCursorBefore: (seq: number) => void;
  readonly pushPoison: (row?: PushRowInput) => number;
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

export interface HarnessQueryOptions {
  readonly scope_key?: string | undefined;
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
  readonly max_taint?: Taint | undefined;
  readonly min_commit_seq?: number | undefined;
}

export interface MemoryTransportOptions {
  readonly manualSleep?: boolean | undefined;
}

export interface TestExtensionOptions {
  readonly transport?: MemoryWireTransport | undefined;
  readonly manualSleep?: boolean | undefined;
  readonly autoPoll?: boolean | undefined;
  readonly heartbeatEveryPolls?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export interface ExtensionHarness {
  readonly transport: MemoryWireTransport;
  readonly runner: () => ExtensionRunner;
  readonly pushRows: (rows: readonly PushRowInput[]) => number;
  readonly pushBundleChanged: (change: PushBundleChangedInput) => number;
  readonly expireCursorBefore: (seq: number) => void;
  readonly pushPoison: (row?: PushRowInput) => number;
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
    readonly untrustedState?: JcsValue | null | undefined;
  }) => Promise<void>;
  readonly assertCheckpointFired: (min?: number) => void;
  readonly assertQuarantined: (min?: number) => void;
  readonly repair: (opts?: { readonly drop_poison?: boolean | undefined }) => Promise<RepairResponse>;
  readonly simulateCrashAndRebuild: () => Promise<ExtensionRunner>;
  readonly stop: () => Promise<void>;
}
