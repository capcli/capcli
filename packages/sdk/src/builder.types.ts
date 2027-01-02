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
export type CellTurnCtx<
  TCellId extends string,
  TMode extends CellMode,
  TState,
  TSelfMsg extends string,
  TTaint extends Taint = Taint,
> = CellContext<TMode, TState, TSelfMsg, TTaint, ContractSendMap, ContractIoMap, TCellId>;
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
export type InferMessageViews<TSpec, TCellViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews> = [PrefetchOf<TSpec>] extends [
  never,
]
  ? TCellViews
  : TCellViews & { readonly [K in keyof PrefetchOf<TSpec>]: CellViewSlot<ViewRowOf<PrefetchOf<TSpec>[K][0] & string>> };
export type CellMessageShape = Omit<CellMessageSpecBase, "upcast">;
export type CellSubscribeShape = Pick<CellMessageSpecBase, "schema" | "require_clean" | "transitions">;
export type CellMessageMap = Readonly<Record<string, CellMessageShape>>;
export type CellSubscribeMap = Readonly<Record<string, CellSubscribeShape>>;
export type InferHandlerTaint<TSpec> = TSpec extends { readonly require_clean: true } ? "clean" : Taint;
export type CellHandlersMap<
  TMode extends CellMode,
  TState,
  TMsgs extends CellMessageMap,
  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
  TCellId extends string = string,
> = {
  readonly [K in keyof TMsgs]: (
    args: CellTurnHandlerArgs<
      TMode,
      TState,
      InferMessagePayload<TMsgs[K]>,
      InferMessageViews<TMsgs[K], TViews>,
      CellTurnCtx<TCellId, TMode, TState, keyof TMsgs & string, InferHandlerTaint<TMsgs[K]>>
    >,
  ) => readonly EffectLike[];
};
export interface CellSubscribeSpec<
  TMode extends CellMode,
  TState,
  TPayload,
  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
  TSelfMsg extends string = string,
  TTaint extends Taint = Taint,
  TCellId extends string = string,
> {
  readonly schema: SchemaDef<TPayload>;
  readonly require_clean?: boolean | undefined;
  readonly transitions?: readonly TransitionPair[] | undefined;
  readonly handle: (
    args: CellTurnHandlerArgs<TMode, TState, NoInfer<TPayload>, TViews, CellTurnCtx<TCellId, TMode, TState, TSelfMsg, TTaint>>,
  ) => readonly EffectLike[];
}
type FixturePrefetchOf<TPrefetch extends Readonly<Record<string, readonly [string, unknown]>>> = {
  readonly [K in keyof TPrefetch]?: { readonly items: readonly ViewRowOf<TPrefetch[K][0] & string>[] };
};
export type InferFixturePrefetch<TSpec> = [PrefetchOf<TSpec>] extends [never]
  ? Readonly<Record<string, { readonly items: readonly JcsObject[] }>>
  : FixturePrefetchOf<PrefetchOf<TSpec>>;
export interface FixtureFactory<TMode extends CellMode, TState, TMsgs extends CellMessageMap, TSubs extends CellSubscribeMap> {
  readonly turn: <
    const TMsg extends (keyof TMsgs & string) | (keyof TSubs & string),
    const TSchemaVer extends number | undefined = undefined,
  >(
    spec: CellFixtureTurn<
      TSchemaVer extends number ? JcsValue : TMode extends "stateless" ? null : TState,
      TMsg,
      TSchemaVer extends number
        ? JcsValue
        : TMsg extends keyof TMsgs
          ? InferMessagePayload<TMsgs[TMsg]>
          : TMsg extends keyof TSubs
            ? InferMessagePayload<TSubs[TMsg]>
            : never,
      TMsg extends keyof TMsgs ? InferFixturePrefetch<TMsgs[TMsg]> : Readonly<Record<string, { readonly items: readonly JcsObject[] }>>
    >,
  ) => CellFixtureTurn;
}
export type PartitionKeyIn<TShape, TKey extends string> = string extends TKey ? true : TKey extends keyof TShape ? true : false;
export type PartitionKeyInMessages<TMsgs extends CellMessageMap, TKey extends string> = true extends {
  readonly [K in keyof TMsgs]: PartitionKeyIn<InferMessagePayload<TMsgs[K]>, TKey>;
}[keyof TMsgs]
  ? true
  : false;
export type PartitionKeyInSubscribes<TSubPayloads, TKey extends string> = true extends {
  readonly [K in keyof TSubPayloads]: PartitionKeyIn<TSubPayloads[K], TKey>;
}[keyof TSubPayloads]
  ? true
  : false;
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

export interface CellConfig<TSelf> {
  readonly summary: (text: string) => TSelf;
  readonly meta: (key: string, value: string | number | boolean) => TSelf;
  readonly supersedes: (cell_id: string) => TSelf;
  readonly retired: () => TSelf;
  readonly limits: (limits: CellLimits) => TSelf;
  readonly rights: (rights: readonly TypedCellRight[]) => TSelf;
}
export interface CellDocStep<TCellId extends string> extends CellConfig<CellDocStep<TCellId>> {
  readonly doc: (text: string) => CellModeStep<TCellId>;
}
export type CellViewsArg = Readonly<Record<string, CellViewSlot>>;
export interface CellStepShape<
  TCellId extends string = string,
  TMode extends CellMode = CellMode,
  TState = unknown,
  TViews extends CellViewsArg = EmptyViews,
  TMsgs extends CellMessageMap = NoSubs,
  TKeyOk extends boolean = boolean,
  TPartitionBy extends string = string,
  TSubs extends CellSubscribeMap = NoSubs,
> {
  readonly cellId: TCellId;
  readonly mode: TMode;
  readonly state: TState;
  readonly views: TViews;
  readonly msgs: TMsgs;
  readonly keyOk: TKeyOk;
  readonly partitionBy: TPartitionBy;
  readonly subs: TSubs;
}
type StepShapeAny = CellStepShape<string, CellMode, unknown, CellViewsArg, CellMessageMap, boolean, string, CellSubscribeMap>;
type ShapeWith<S extends StepShapeAny, TPatch> = Omit<S, keyof TPatch> & TPatch;
type SubscribesArg<
  TMode extends CellMode,
  TState,
  TViews extends CellViewsArg,
  TSelfMsg extends string,
  TCellId extends string,
  TSubPayloads,
> = {
  readonly [K in keyof TSubPayloads]: K extends TopicKey
    ? CellSubscribeSpec<TMode, TState, TSubPayloads[K], TViews, TSelfMsg, Taint, TCellId>
    : never;
};
type SubsMapOf<TSubPayloads> = { readonly [K in keyof TSubPayloads & TopicKey]: { readonly schema: SchemaDef<TSubPayloads[K]> } };
type NoSubs = Readonly<Record<never, never>>;
type KeyOkAfterSubs<TKeyOk extends boolean, TSubPayloads, TPartitionBy extends string> = TKeyOk extends true
  ? true
  : PartitionKeyInSubscribes<TSubPayloads, TPartitionBy>;
type KeyOkAfterMsgs<TKeyOk extends boolean, TMsgs extends CellMessageMap, TPartitionBy extends string> = TKeyOk extends true
  ? true
  : PartitionKeyInMessages<TMsgs, TPartitionBy>;
type FixturesFn<TMode extends CellMode, TState, TMsgs extends CellMessageMap, TSubs extends CellSubscribeMap, TKeyOk extends boolean> = (
  fn: (f: FixtureFactory<TMode, TState, TMsgs, TSubs>) => readonly CellFixtureTurn[],
) => TKeyOk extends true ? CellBuildStep : CellUnkeyedStep;
type MessagesMember<S extends StepShapeAny> = {
  readonly messages: <const TMsgs extends Readonly<Record<string, CellMessageSpec<unknown>>>>(
    messages: TMsgs,
  ) => CellHandlersStep<ShapeWith<S, { readonly msgs: TMsgs; readonly keyOk: KeyOkAfterMsgs<S["keyOk"], TMsgs, S["partitionBy"]> }>>;
};
type FixturesMember<S extends StepShapeAny> = {
  readonly fixtures: FixturesFn<S["mode"], S["state"], S["msgs"], S["subs"], S["keyOk"]>;
};
type SubscribedShape<S extends StepShapeAny, TSubPayloads> = ShapeWith<
  S,
  { readonly subs: SubsMapOf<TSubPayloads>; readonly keyOk: KeyOkAfterSubs<S["keyOk"], TSubPayloads, S["partitionBy"]> }
>;
type SubscribesMember<TPhase extends "handlers" | "afterHandlers", S extends StepShapeAny> = {
  readonly subscribes: [keyof S["subs"]] extends [never]
    ? <TSubPayloads>(
        subs: SubscribesArg<S["mode"], S["state"], S["views"], keyof S["msgs"] & string, S["cellId"], TSubPayloads>,
      ) => TPhase extends "handlers"
        ? CellHandlersStep<SubscribedShape<S, TSubPayloads>>
        : CellFixturesStep<SubscribedShape<S, TSubPayloads>>
    : never;
};
type CellStepPhase = "state" | "content" | "subscribed" | "handlers" | "afterHandlers" | "fixtures";
type StepMembers<TPhase extends CellStepPhase, S extends StepShapeAny> = TPhase extends "state"
  ? {
      readonly state: <TNextState>(
        schema: SchemaDef<TNextState>,
        configure?: (st: StateConfigBuilder<TNextState>) => StateConfigBuilder<TNextState>,
      ) => CellContentStep<
        ShapeWith<
          S,
          {
            readonly state: TNextState;
            readonly keyOk: S["mode"] extends "partitioned" ? PartitionKeyIn<TNextState, S["partitionBy"]> : true;
          }
        >
      >;
    }
  : TPhase extends "content"
    ? {
        readonly prefetch: <const TNextViews extends PrefetchMap>(
          views: TNextViews,
        ) => CellContentStep<
          ShapeWith<S, { readonly views: S["views"] & { readonly [K in keyof TNextViews]: CellViewSlot<ViewRowOf<TNextViews[K][0]>> } }>
        >;
        readonly subscribes: <TSubPayloads>(
          subs: SubscribesArg<S["mode"], S["state"], S["views"], string, S["cellId"], TSubPayloads>,
        ) => CellSubscribedStep<SubscribedShape<S, TSubPayloads>>;
      } & MessagesMember<S>
    : TPhase extends "subscribed"
      ? MessagesMember<S> & FixturesMember<S>
      : TPhase extends "handlers"
        ? SubscribesMember<"handlers", S> & {
            readonly handlers: (
              handlers: CellHandlersMap<S["mode"], S["state"], S["msgs"], S["views"], S["cellId"]>,
            ) => CellAfterHandlersStep<S>;
          }
        : TPhase extends "afterHandlers"
          ? SubscribesMember<"afterHandlers", S> & FixturesMember<S>
          : FixturesMember<S>;
type CellStep<TPhase extends CellStepPhase, S extends StepShapeAny> = CellConfig<CellStep<TPhase, S>> & StepMembers<TPhase, S>;
export type CellStateStep<S extends StepShapeAny> = CellStep<"state", S>;
export type CellContentStep<S extends StepShapeAny> = CellStep<"content", S>;
export type CellSubscribedStep<S extends StepShapeAny> = CellStep<"subscribed", S>;
export type CellHandlersStep<S extends StepShapeAny> = CellStep<"handlers", S>;
export type CellAfterHandlersStep<S extends StepShapeAny> = CellStep<"afterHandlers", S>;
export type CellFixturesStep<S extends StepShapeAny> = CellStep<"fixtures", S>;
export interface CellModeStep<TCellId extends string> extends CellConfig<CellModeStep<TCellId>> {
  readonly partitioned: <const TKey extends string>(
    partition_by: TKey,
  ) => CellStateStep<CellStepShape<TCellId, "partitioned", null, EmptyViews, NoSubs, false, TKey, NoSubs>>;
  readonly stateless: () => CellContentStep<CellStepShape<TCellId, "stateless", null, EmptyViews, NoSubs, true, string, NoSubs>>;
  readonly singleton: () => CellStateStep<CellStepShape<TCellId, "singleton", null, EmptyViews, NoSubs, true, string, NoSubs>>;
}
export interface CellBuildStep extends CellConfig<CellBuildStep> {
  readonly build: () => BuiltCellModule;
}
export interface CellUnkeyedStep extends CellConfig<CellUnkeyedStep> {
  readonly build: never;
}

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
export interface ResourceHttpStep {
  readonly http: (spec: HttpTransportSpec) => ResourceOperationsStep;
}
export interface ResourceOperationsStep {
  readonly openapi_lock: (spec: OpenApiLockSpec) => ResourceLockedStep;
  readonly operations: OperationsFn<ResourceBuildStep>;
}
export interface ResourceLockedStep {
  readonly operations: OperationsFn<ResourceBuildStep>;
}
export interface ResourceBuildStep {
  readonly webhook: (spec: WebhookSpec) => ResourceBuildStep;
  readonly build: () => ResourceSpec;
}

interface TaintStep<TSelf> {
  readonly taint_policy: (policy: TaintPolicy) => TSelf;
}
export interface ExternalViewDocStep extends TaintStep<ExternalViewDocStep> {
  readonly doc: (text: string) => ExternalViewParamsStep;
}
export interface ExternalViewParamsStep extends TaintStep<ExternalViewParamsStep> {
  readonly params: <TParams>(schema: SchemaDef<TParams>) => ExternalViewRowStep;
}
export interface ExternalViewRowStep extends TaintStep<ExternalViewRowStep> {
  readonly row: <TRow>(schema: SchemaDef<TRow>) => ExternalViewSimMockStep;
}
export interface ExternalViewSimMockStep extends TaintStep<ExternalViewSimMockStep> {
  readonly sim_mock: (rows: readonly JcsObject[]) => ExternalViewBuildStep;
}
export interface ExternalViewBuildStep extends TaintStep<ExternalViewBuildStep> {
  readonly build: () => ExternalViewSpec;
}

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
type IoPayload<R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string, TKind> = TKind extends "steps"
  ? readonly ScenarioIoSequenceStep<ContractIoRes<R, O>>[]
  : TKind extends "fail"
    ? DiagnosticCode
    : TKind extends "fault"
      ? ScenarioIoFault
      : ContractIoRes<R, O>;
type IoCallArgs<R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string, TKind> = TKind extends "ok" | "fail"
  ? readonly [resolution: TKind, payload?: IoPayload<R, O, TKind>]
  : readonly [payload: IoPayload<R, O, TKind>];
type ContractIoFn<TKind> = <R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string>(
  resource_id: R,
  op: O,
  ...args: IoCallArgs<R, O, TKind>
) => void;
type ScenarioEmitFn = <const TTarget extends ScenarioEmitTarget>(target: TTarget, payload: ScenarioEmitPayload<TTarget>) => Promise<void>;
export type TypedScenarioHarness = Pick<ScenarioHarness, "nowMs" | "advanceClockMs" | "assertDenied" | "assert"> & {
  readonly emit: ScenarioEmitFn;
  readonly emitUntrusted: ScenarioEmitFn;
  readonly drain: (opts?: ScenarioDrainOptions) => Promise<void>;
  readonly mockIo: ContractIoFn<"res">;
  readonly mockIoSequence: ContractIoFn<"steps">;
  readonly mockIoFault: ContractIoFn<"fault">;
  readonly reconcileIo: ContractIoFn<"ok"> & ContractIoFn<"fail">;
  readonly injectWebhook: (resource_id: keyof ContractIoMap & string, body: JcsValue) => Promise<void>;
  readonly assertCell: <C extends keyof ContractCellStates & string>(
    cell_id: C,
    partition_key: string,
    pred: (state: ContractCellStates[C] | null) => boolean,
  ) => void;
  readonly query: TypedScenarioScopeView["query"];
  readonly asScope: (scope_key: string, fn: (scope: TypedScenarioScopeView) => void) => void;
};
export interface ScenarioScopedBuilder {
  readonly run: (fn: (t: TypedScenarioHarness) => Promise<void> | void) => ScenarioSpec<TypedScenarioHarness>;
}
export interface ScenarioBuilder {
  readonly scope: (scope_key: string) => ScenarioScopedBuilder;
}
