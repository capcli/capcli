import type {
  BuiltCellModule,
  CellContext,
  CellFixtureTurn,
  CellIoOperationShape,
  CellLimits,
  CellMessageManifest,
  CellMode,
  CellTurnHandlerArgs,
  CellViewSlot,
  DiagnosticCode,
  EffectLike,
  ExternalViewSpec,
  HttpTransportSpec,
  InferSchema,
  Int,
  IoReply,
  JcsObject,
  JcsValue,
  OpenApiLockSpec,
  PrefetchParamBinding,
  ResourceOpSpec,
  ResourceSpec,
  ScenarioDrainOptions,
  ScenarioHarness,
  ScenarioIoFault,
  ScenarioIoSequenceStep,
  ScenarioQueryResult,
  ScenarioSpec,
  SchemaDef,
  SchemaLiteral,
  SchemaNode,
  Taint,
  TaintPolicy,
  TransitionPair,
  UpcastStepFn,
  WebhookSpec,
} from "@capcli/protocol";
export interface CellMessages {
  readonly _unaugmented?: true | undefined;
}
export interface CellStates {
  readonly _unaugmented?: true | undefined;
}
export interface TopicMessages {
  readonly _unaugmented?: true | undefined;
}
export interface IoOperations {
  readonly _unaugmented?: true | undefined;
}
export interface Views {
  readonly _unaugmented?: true | undefined;
}
export interface ExternalViews {
  readonly _unaugmented?: true | undefined;
}

export type ResolveAugmentedMap<TMap, TFallback> = Exclude<keyof TMap, "_unaugmented"> extends never
  ? TFallback
  : Omit<TMap, "_unaugmented">;
export type ContractSendMap = ResolveAugmentedMap<CellMessages, Readonly<Record<string, unknown>>> &
  ResolveAugmentedMap<TopicMessages, Readonly<Record<string, unknown>>>;
export type ContractIoMap = ResolveAugmentedMap<IoOperations, Readonly<Record<string, Readonly<Record<string, CellIoOperationShape>>>>>;
export type ContractIoRes<R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string> = ContractIoMap[R][O] extends {
  readonly res: infer TRes;
}
  ? TRes
  : JcsValue;
export type ContractViewsMap = ResolveAugmentedMap<
  Views,
  Readonly<Record<string, { readonly params: JcsObject; readonly row: JcsObject }>>
>;
export type ContractExternalViewsMap = Omit<
  ResolveAugmentedMap<ExternalViews, Readonly<Record<`${string}.${string}`, { readonly params: JcsObject; readonly row: JcsObject }>>>,
  Exclude<keyof Views, "_unaugmented">
>;
export type ExternalViewRowOf<TViewName extends string> = TViewName extends keyof ContractExternalViewsMap
  ? ContractExternalViewsMap[TViewName]["row"]
  : JcsObject;
export type ExternalViewParamsOf<TViewName extends string> = TViewName extends keyof ContractExternalViewsMap
  ? ContractExternalViewsMap[TViewName]["params"]
  : JcsObject;
export type ContractCellStates = ResolveAugmentedMap<CellStates, Readonly<Record<string, JcsValue>>>;
export type ContractCellId = Exclude<keyof CellStates, "_unaugmented"> extends never
  ? string
  : Exclude<keyof CellStates, "_unaugmented"> & string;
export type TypedCellRight =
  | `emit:${keyof ContractSendMap & string}`
  | { readonly [R in keyof ContractIoMap & string]: `io:${R}.${keyof ContractIoMap[R] & string}` }[keyof ContractIoMap & string]
  | `view:${keyof ContractViewsMap & string}`;
export type EmptyViews = Readonly<Record<never, CellViewSlot>>;
export type ViewRowOf<TViewName extends string> = TViewName extends keyof ContractViewsMap ? ContractViewsMap[TViewName]["row"] : JcsObject;
export type ViewParamsOf<TViewName extends string> = TViewName extends keyof ContractViewsMap
  ? ContractViewsMap[TViewName]["params"]
  : JcsObject;

export interface SchemaNodeCarrier {
  readonly node: SchemaNode;
}
export interface MessageUpcastBuilder<TPayload> {
  readonly from: <TOld>(from_ver: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStep<TPayload>;
}
export interface MessageUpcastStep<TPayload = JcsValue> extends MessageUpcastBuilder<TPayload> {
  readonly from_ver: number;
  readonly schema: SchemaNodeCarrier;
  readonly upcast: UpcastStepFn;
  readonly steps?: readonly { readonly from_ver: number; readonly upcast: UpcastStepFn }[] | undefined;
}
export type PrefetchParams<TParams> = { readonly [K in keyof TParams]: PrefetchParamBinding };
export type PrefetchScalar = string | number | boolean | null;
export interface PrefetchBind {
  readonly payload: (path: string, fallback?: PrefetchScalar) => Extract<PrefetchParamBinding, { readonly source: "payload" | "state" }>;
  readonly state: (path: string, fallback?: PrefetchScalar) => Extract<PrefetchParamBinding, { readonly source: "payload" | "state" }>;
  readonly const: (value: PrefetchScalar) => Extract<PrefetchParamBinding, { readonly source: "const" }>;
}
export type PrefetchSlotEntry<TViewId extends string = string> = readonly [TViewId, PrefetchParams<ViewParamsOf<TViewId>>];
export type PrefetchSlotAny = { readonly [V in keyof ContractViewsMap & string]: PrefetchSlotEntry<V> }[keyof ContractViewsMap & string];
export type PrefetchMap = Readonly<Record<string, PrefetchSlotAny>>;

export interface CellMessageSpecBase extends Omit<CellMessageManifest, "schema" | "prefetch" | "require_clean"> {
  readonly schema: SchemaNodeCarrier;
  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry>> | undefined;
  readonly require_clean?: boolean | undefined;
  readonly upcast?: ((u: MessageUpcastBuilder<JcsValue>) => MessageUpcastStep) | undefined;
}
export interface CellMessageSpec<TPayload> extends Omit<CellMessageSpecBase, "schema" | "prefetch" | "upcast"> {
  readonly schema: SchemaDef<TPayload>;
  readonly prefetch?: Readonly<Record<string, PrefetchSlotAny>> | undefined;
  readonly upcast?: ((u: MessageUpcastBuilder<TPayload>) => MessageUpcastStep<TPayload>) | undefined;
}
export type InferMessagePayload<TSpec> = TSpec extends { readonly schema: SchemaDef<infer TPayload> } ? TPayload : JcsValue;
type PrefetchOf<TSpec> = TSpec extends { readonly prefetch: infer TPrefetch extends Readonly<Record<string, readonly [string, unknown]>> }
  ? TPrefetch
  : never;
type CellViewsArg = Readonly<Record<string, CellViewSlot>>;
export type InferMessageViews<TSpec, TCellViews extends CellViewsArg = EmptyViews> = [PrefetchOf<TSpec>] extends [never]
  ? TCellViews
  : TCellViews & { readonly [K in keyof PrefetchOf<TSpec>]: CellViewSlot<ViewRowOf<PrefetchOf<TSpec>[K][0] & string>> };
export type CellMessageMap = Readonly<Record<string, Omit<CellMessageSpecBase, "upcast">>>;
export type CellSubscribeMap = Readonly<Record<string, Pick<CellMessageSpecBase, "schema" | "require_clean" | "transitions">>>;
export type InferHandlerTaint<TSpec> = TSpec extends { readonly require_clean: true } ? "clean" : Taint;
export type CellHandlersMap<
  TMode extends CellMode,
  TState,
  TMsgs,
  TViews extends CellViewsArg = EmptyViews,
  TId extends string = string,
> = {
  readonly [K in keyof TMsgs]: (
    args: CellTurnHandlerArgs<
      TMode,
      TState,
      InferMessagePayload<TMsgs[K]>,
      InferMessageViews<TMsgs[K], TViews>,
      CellContext<TMode, TState, keyof TMsgs & string, InferHandlerTaint<TMsgs[K]>, ContractSendMap, ContractIoMap, TId>
    >,
  ) => readonly EffectLike[];
};
export interface CellSubscribeSpec<
  TMode extends CellMode,
  TState,
  TPayload,
  TViews extends CellViewsArg = EmptyViews,
  TSelfMsg extends string = string,
  TTaint extends Taint = Taint,
  TId extends string = string,
> {
  readonly schema: SchemaDef<TPayload>;
  readonly require_clean?: boolean | undefined;
  readonly transitions?: readonly TransitionPair[] | undefined;
  readonly handle: (
    args: CellTurnHandlerArgs<
      TMode,
      TState,
      NoInfer<TPayload>,
      TViews,
      CellContext<TMode, TState, TSelfMsg, TTaint, ContractSendMap, ContractIoMap, TId>
    >,
  ) => readonly EffectLike[];
}
type FixturePrefetchOf<TPrefetch extends Readonly<Record<string, readonly [string, unknown]>>> = {
  readonly [K in keyof TPrefetch]?: { readonly items: readonly ViewRowOf<TPrefetch[K][0] & string>[] };
};
export type InferFixturePrefetch<TSpec> = [PrefetchOf<TSpec>] extends [never]
  ? Readonly<Record<string, { readonly items: readonly JcsObject[] }>>
  : FixturePrefetchOf<PrefetchOf<TSpec>>;
type FixturePayload<TMsgs, TSubs, TMsg> = TMsg extends keyof TMsgs
  ? InferMessagePayload<TMsgs[TMsg]>
  : TMsg extends keyof TSubs
    ? InferMessagePayload<TSubs[TMsg]>
    : never;
export interface FixtureFactory<TMode extends CellMode, TState, TMsgs, TSubs> {
  readonly turn: <
    const TMsg extends (keyof TMsgs & string) | (keyof TSubs & string),
    const TSchemaVer extends number | undefined = undefined,
  >(
    spec: CellFixtureTurn<
      TSchemaVer extends number ? JcsValue : TMode extends "stateless" ? null : TState,
      TMsg,
      TSchemaVer extends number ? JcsValue : FixturePayload<TMsgs, TSubs, TMsg>,
      TMsg extends keyof TMsgs ? InferFixturePrefetch<TMsgs[TMsg]> : Readonly<Record<string, { readonly items: readonly JcsObject[] }>>
    >,
  ) => CellFixtureTurn;
}
export type PartitionKeyIn<TShape, TKey> = TKey extends string
  ? string extends TKey
    ? true
    : TKey extends keyof TShape
      ? true
      : false
  : true;
export type PartitionKeyInMessages<TMsgs, TKey> = TKey extends string
  ? true extends { readonly [K in keyof TMsgs]: PartitionKeyIn<InferMessagePayload<TMsgs[K]>, TKey> }[keyof TMsgs]
    ? true
    : false
  : true;
export type PartitionKeyInSubscribes<TSubPayloads, TKey> = TKey extends string
  ? true extends { readonly [K in keyof TSubPayloads]: PartitionKeyIn<TSubPayloads[K], TKey> }[keyof TSubPayloads]
    ? true
    : false
  : true;
export type StateIndexPath<TState, TDepth extends readonly 0[] = []> = TState extends Readonly<Record<string, unknown>>
  ? {
      [K in keyof TState & string]: TDepth["length"] extends 3
        ? K
        : K | `${K}.${StateIndexPath<NonNullable<TState[K]>, [...TDepth, 0]> & string}`;
    }[keyof TState & string]
  : never;
export interface StateConfigBuilder<TState> {
  readonly index: (fields: StateIndexPath<TState> | readonly StateIndexPath<TState>[]) => StateConfigBuilder<TState>;
  readonly upcast: <TOld>(from_ver: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TState) => StateConfigBuilder<TState>;
}
export type TopicKey = `topic.${string}`;

export type SchemaCompositeArg =
  | SchemaNodeCarrier
  | SchemaLiteral
  | readonly [SchemaLiteral, ...SchemaLiteral[]]
  | Readonly<Record<string, SchemaNodeCarrier>>
  | { readonly resource: string; readonly op: string };
type OptionalKeys<TShape extends Readonly<Record<string, SchemaNodeCarrier>>> = {
  [K in keyof TShape]: undefined extends InferSchema<TShape[K]> ? K : never;
}[keyof TShape];
export type InferObjectShape<TShape extends Readonly<Record<string, SchemaNodeCarrier>>> = {
  readonly [K in Exclude<keyof TShape, OptionalKeys<TShape>>]: InferSchema<TShape[K]>;
} & { readonly [K in OptionalKeys<TShape>]?: InferSchema<TShape[K]> };
export interface SchemaDsl {
  readonly string: () => SchemaDef<string>;
  readonly int: () => SchemaDef<Int>;
  readonly number: () => SchemaDef<number>;
  readonly boolean: () => SchemaDef<boolean>;
  readonly enum: <const TValues extends readonly [SchemaLiteral, ...SchemaLiteral[]]>(values: TValues) => SchemaDef<TValues[number]>;
  readonly literal: <const TValue extends SchemaLiteral>(value: TValue) => SchemaDef<TValue>;
  readonly array: <TItem>(items: SchemaDef<TItem>) => SchemaDef<readonly TItem[]>;
  readonly object: <TShape extends Readonly<Record<string, SchemaNodeCarrier>>>(shape: TShape) => SchemaDef<InferObjectShape<TShape>>;
  readonly ref: (cell_id: ContractCellId) => SchemaDef<string>;
  readonly io_reply: <
    TResource extends keyof ContractIoMap & string,
    TOp extends keyof ContractIoMap[TResource] & string,
    TData = JcsValue extends ContractIoRes<TResource, TOp> ? JcsObject : ContractIoRes<TResource, TOp>,
  >(
    resource_id: TResource,
    op: TOp,
  ) => SchemaDef<IoReply<TData>>;
  readonly opaque: () => SchemaDef<JcsObject>;
  readonly optional: <TInner>(inner: SchemaDef<TInner>) => SchemaDef<TInner | undefined>;
  readonly nullable: <TInner>(inner: SchemaDef<TInner>) => SchemaDef<TInner | null>;
}

export interface CellConfig {
  readonly summary: (text: string) => this;
  readonly meta: (key: string, value: string | number | boolean) => this;
  readonly supersedes: (cell_id: string) => this;
  readonly retired: () => this;
  readonly limits: (limits: CellLimits) => this;
  readonly rights: (rights: readonly TypedCellRight[]) => this;
}
type NoSubs = Readonly<Record<never, never>>;
type MessageSpecs = Readonly<Record<string, CellMessageSpec<unknown>>>;
type UnsatisfiedKey<TKey extends string | null, TOk extends boolean> = TKey extends string ? (TOk extends true ? null : TKey) : null;
type FixturesFn<TMode extends CellMode, TState, TMsgs, TSubs, TKey extends string | null> = (
  fn: (f: FixtureFactory<TMode, TState, TMsgs, TSubs>) => readonly CellFixtureTurn[],
) => TKey extends null ? CellBuildStep : CellUnkeyedStep;
type SubscribesArg<
  TMode extends CellMode,
  TState,
  TViews extends CellViewsArg,
  TSelfMsg extends string,
  TId extends string,
  TSubPayloads,
> = {
  readonly [K in keyof TSubPayloads]: K extends TopicKey
    ? CellSubscribeSpec<TMode, TState, TSubPayloads[K], TViews, TSelfMsg, Taint, TId>
    : never;
};
type SubsMapOf<TSubPayloads> = { readonly [K in keyof TSubPayloads & TopicKey]: { readonly schema: SchemaDef<TSubPayloads[K]> } };
export type CellDocStep<TId extends string> = CellConfig & { readonly doc: (text: string) => CellModeStep<TId> };
export type CellModeStep<TId extends string> = CellConfig & {
  readonly partitioned: <const TKey extends string>(partition_by: TKey) => CellStateStep<TId, "partitioned", TKey>;
  readonly singleton: () => CellStateStep<TId, "singleton", null>;
  readonly stateless: () => CellContentStep<TId, "stateless", null, EmptyViews, null>;
};
export type CellStateStep<TId extends string, TMode extends CellMode, TKey extends string | null> = CellConfig & {
  readonly state: <TState>(
    schema: SchemaDef<TState>,
    configure?: (st: StateConfigBuilder<TState>) => StateConfigBuilder<TState>,
  ) => CellContentStep<TId, TMode, TState, EmptyViews, UnsatisfiedKey<TKey, PartitionKeyIn<TState, TKey>>>;
};
export type CellContentStep<
  TId extends string,
  TMode extends CellMode,
  TState,
  TViews extends CellViewsArg,
  TKey extends string | null,
> = CellConfig & {
  readonly prefetch: <const TMore extends PrefetchMap>(
    views: TMore,
  ) => CellContentStep<TId, TMode, TState, TViews & { readonly [K in keyof TMore]: CellViewSlot<ViewRowOf<TMore[K][0]>> }, TKey>;
  readonly subscribes: <TSubPayloads>(
    subs: SubscribesArg<TMode, TState, TViews, string, TId, TSubPayloads>,
  ) => CellSubscribedStep<
    TId,
    TMode,
    TState,
    TViews,
    SubsMapOf<TSubPayloads>,
    UnsatisfiedKey<TKey, PartitionKeyInSubscribes<TSubPayloads, TKey>>
  >;
  readonly messages: <const TMsgs extends MessageSpecs>(
    messages: TMsgs,
  ) => CellHandlersStep<readonly [TId, TMode, TState, TViews, TMsgs, NoSubs, UnsatisfiedKey<TKey, PartitionKeyInMessages<TMsgs, TKey>>]>;
};
export type CellSubscribedStep<
  TId extends string,
  TMode extends CellMode,
  TState,
  TViews extends CellViewsArg,
  TSubs,
  TKey extends string | null,
> = CellConfig & {
  readonly messages: <const TMsgs extends MessageSpecs>(
    messages: TMsgs,
  ) => CellHandlersStep<readonly [TId, TMode, TState, TViews, TMsgs, TSubs, UnsatisfiedKey<TKey, PartitionKeyInMessages<TMsgs, TKey>>]>;
  readonly fixtures: FixturesFn<TMode, TState, NoSubs, TSubs, TKey>;
};
export type CellStepTuple = readonly [
  id: string,
  mode: CellMode,
  state: unknown,
  views: CellViewsArg,
  msgs: unknown,
  subs: unknown,
  key: string | null,
];
type CellSubscribedKey<TStep extends CellStepTuple, TSubPayloads> = UnsatisfiedKey<
  TStep[6],
  PartitionKeyInSubscribes<TSubPayloads, TStep[6]>
>;
type CellSubscribedNextStep<TStep extends CellStepTuple, TSubPayloads, TPhase extends "handlers" | "fixtures"> = TPhase extends "handlers"
  ? CellHandlersStep<
      readonly [TStep[0], TStep[1], TStep[2], TStep[3], TStep[4], SubsMapOf<TSubPayloads>, CellSubscribedKey<TStep, TSubPayloads>]
    >
  : CellFixturesStep<TStep[1], TStep[2], TStep[4], SubsMapOf<TSubPayloads>, CellSubscribedKey<TStep, TSubPayloads>>;
type CellPhaseStep<TStep extends CellStepTuple, TPhase extends "handlers" | "fixtures"> = CellConfig & {
  readonly subscribes: [keyof TStep[5]] extends [never]
    ? <TSubPayloads>(
        subs: SubscribesArg<TStep[1], TStep[2], TStep[3], keyof TStep[4] & string, TStep[0], TSubPayloads>,
      ) => CellSubscribedNextStep<TStep, TSubPayloads, TPhase>
    : never;
} & (TPhase extends "handlers"
    ? {
        readonly handlers: (handlers: CellHandlersMap<TStep[1], TStep[2], TStep[4], TStep[3], TStep[0]>) => CellAfterHandlersStep<TStep>;
      }
    : { readonly fixtures: FixturesFn<TStep[1], TStep[2], TStep[4], TStep[5], TStep[6]> });
export type CellHandlersStep<TStep extends CellStepTuple> = CellPhaseStep<TStep, "handlers">;
export type CellAfterHandlersStep<TStep extends CellStepTuple> = CellPhaseStep<TStep, "fixtures">;
export type CellFixturesStep<TMode extends CellMode, TState, TMsgs, TSubs, TKey extends string | null> = CellConfig & {
  readonly fixtures: FixturesFn<TMode, TState, TMsgs, TSubs, TKey>;
};
export type CellBuildStep = CellConfig & { readonly build: () => BuiltCellModule };
export type CellUnkeyedStep = CellConfig & { readonly build: never };

export type InferOpReq<TOp> = TOp extends { readonly req: SchemaDef<infer TReq> } ? TReq : JcsValue;
export type InferOpRes<TOp> = TOp extends { readonly res: SchemaDef<infer TRes> } ? TRes : JcsValue;
export interface ResourceOpInput<TReq = JcsValue, TRes = JcsValue> extends Omit<ResourceOpSpec, "req" | "res" | "sim_mock"> {
  readonly req: SchemaDef<TReq>;
  readonly res: SchemaDef<TRes>;
  readonly sim_mock?: NoInfer<TRes> | undefined;
}
type OperationsFn<TNext> = <
  const TOps extends { readonly [K in keyof TOps]: ResourceOpInput<NoInfer<InferOpReq<TOps[K]>>, NoInfer<InferOpRes<TOps[K]>>> },
>(
  ops: TOps,
) => TNext;
export type ResourceHttpStep = { readonly http: (spec: HttpTransportSpec) => ResourceOperationsStep };
export type ResourceOperationsStep = {
  readonly openapi_lock: (spec: OpenApiLockSpec) => ResourceLockedStep;
  readonly operations: OperationsFn<ResourceBuildStep>;
};
export type ResourceLockedStep = { readonly operations: OperationsFn<ResourceBuildStep> };
export type ResourceBuildStep = { readonly webhook: (spec: WebhookSpec) => ResourceBuildStep; readonly build: () => ResourceSpec };

interface TaintStep<TSelf> {
  readonly taint_policy: (policy: TaintPolicy) => TSelf;
}
export type ExternalViewDocStep = TaintStep<ExternalViewDocStep> & { readonly doc: (text: string) => ExternalViewParamsStep };
export type ExternalViewParamsStep = TaintStep<ExternalViewParamsStep> & {
  readonly params: <TParams>(schema: SchemaDef<TParams>) => ExternalViewRowStep;
};
export type ExternalViewRowStep = TaintStep<ExternalViewRowStep> & {
  readonly row: <TRow>(schema: SchemaDef<TRow>) => ExternalViewSimMockStep;
};
export type ExternalViewSimMockStep = TaintStep<ExternalViewSimMockStep> & {
  readonly sim_mock: (rows: readonly JcsObject[]) => ExternalViewBuildStep;
};
export type ExternalViewBuildStep = TaintStep<ExternalViewBuildStep> & { readonly build: () => ExternalViewSpec };

export type ScenarioEmitTarget = {
  readonly [K in keyof ContractSendMap & string]: K | (K extends `${infer TCell}.${infer TMsg}` ? `${TCell}:${string}.${TMsg}` : never);
}[keyof ContractSendMap & string];
export type ScenarioEmitPayload<TTarget extends string> = TTarget extends keyof ContractSendMap
  ? ContractSendMap[TTarget]
  : TTarget extends `${infer TCell}:${string}.${infer TMsg}`
    ? `${TCell}.${TMsg}` extends keyof ContractSendMap
      ? ContractSendMap[`${TCell}.${TMsg}`]
      : never
    : never;
export type ScenarioIoPair = {
  readonly [R in keyof ContractIoMap & string]: {
    readonly [O in keyof ContractIoMap[R] & string]: readonly [R, O];
  }[keyof ContractIoMap[R] & string];
}[keyof ContractIoMap & string];
type QueryableViewsMap = ContractViewsMap & ContractExternalViewsMap;
export interface TypedScenarioScopeView {
  readonly query: <V extends keyof QueryableViewsMap & string>(
    view_id: V,
    params: QueryableViewsMap[V]["params"] & { readonly limit?: number | undefined; readonly cursor?: string | undefined },
  ) => ScenarioQueryResult<QueryableViewsMap[V]["row"]>;
}
type ScenarioEmitFn = <const TTarget extends ScenarioEmitTarget>(target: TTarget, payload: ScenarioEmitPayload<TTarget>) => Promise<void>;
type ScenarioIoFn<TKind extends "res" | "sequence" | "fault" | "ok" | "fail"> = <
  R extends keyof ContractIoMap & string,
  O extends keyof ContractIoMap[R] & string,
>(
  resource_id: R,
  op: O,
  ...args: TKind extends "res"
    ? [payload: ContractIoRes<R, O>]
    : TKind extends "sequence"
      ? [steps: readonly ScenarioIoSequenceStep<ContractIoRes<R, O>>[]]
      : TKind extends "fault"
        ? [fault: ScenarioIoFault]
        : TKind extends "ok"
          ? [resolution: "ok", payload?: ContractIoRes<R, O>]
          : [resolution: "fail", payload?: DiagnosticCode]
) => void;
export type TypedScenarioHarness = Pick<ScenarioHarness, "nowMs" | "advanceClockMs" | "assertDenied" | "assert"> & {
  readonly emit: ScenarioEmitFn;
  readonly emitUntrusted: ScenarioEmitFn;
  readonly drain: (opts?: ScenarioDrainOptions) => Promise<void>;
  readonly mockIo: ScenarioIoFn<"res">;
  readonly mockIoSequence: ScenarioIoFn<"sequence">;
  readonly mockIoFault: ScenarioIoFn<"fault">;
  readonly reconcileIo: ScenarioIoFn<"ok"> & ScenarioIoFn<"fail">;
  readonly injectWebhook: (resource_id: keyof ContractIoMap & string, body: JcsValue) => Promise<void>;
  readonly assertCell: <C extends keyof ContractCellStates & string>(
    cell_id: C,
    partition_key: string,
    pred: (state: ContractCellStates[C] | null) => boolean,
  ) => void;
  readonly query: TypedScenarioScopeView["query"];
  readonly asScope: (scope_key: string, fn: (scope: TypedScenarioScopeView) => void) => void;
};
export type ScenarioScopedBuilder = {
  readonly run: (fn: (t: TypedScenarioHarness) => Promise<void> | void) => ScenarioSpec<TypedScenarioHarness>;
};
export type ScenarioBuilder = { readonly scope: (scope_key: string) => ScenarioScopedBuilder };
