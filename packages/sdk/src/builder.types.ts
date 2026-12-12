import type {
  BuiltCellModule,
  CellFixtureTurn,
  CellIoOperationShape,
  CellMode,
  CellTurnHandlerArgs,
  CellViewSlot,
  EffectLike,
  HttpMethod,
  HttpTransportSpec,
  InferSchema,
  IoDeliveryMode,
  IoReply,
  JcsObject,
  JcsValue,
  OnMaxAttempts,
  OpenApiLockSpec,
  ResourceSpec,
  ScenarioHarness,
  ScenarioSpec,
  SchemaDef,
  SchemaNode,
  Taint,
  TransitionPair,
  UpcastStepFn,
  WebhookSpec,
} from "@capcli/protocol";

export interface CapcliContractAugmentation {
  readonly _capcliContractBrand?: "capcli" | undefined;
}

export type ResolveContract<TKey extends string, TFallback> = CapcliContractAugmentation extends {
  readonly [P in TKey]: infer TContract;
}
  ? TContract
  : TFallback;

export type ContractSendMap = ResolveContract<"cellMessages", Readonly<Record<string, JcsValue>>> &
  ResolveContract<"topicMessages", Readonly<Record<string, JcsValue>>>;

export type ContractIoMap = ResolveContract<"ioOperations", Readonly<Record<string, Readonly<Record<string, CellIoOperationShape>>>>>;

export type ContractViewsMap = ResolveContract<"views", Readonly<Record<string, { readonly params: JcsObject; readonly row: JcsObject }>>>;

export type EmptyViews = Readonly<Record<never, CellViewSlot>>;

export type ViewRowOf<TViewName extends string> = TViewName extends keyof ContractViewsMap ? ContractViewsMap[TViewName]["row"] : JcsObject;

export interface SchemaNodeCarrier {
  readonly node: SchemaNode;
}

export type SchemaCompositeArg =
  | SchemaNodeCarrier
  | string
  | number
  | boolean
  | readonly (string | number | boolean)[]
  | Readonly<Record<string, SchemaNodeCarrier>>
  | { readonly resource: string; readonly op: string };

type OptionalKeys<TShape extends Readonly<Record<string, SchemaNodeCarrier>>> = {
  [K in keyof TShape]: undefined extends InferSchema<TShape[K]> ? K : never;
}[keyof TShape];

type RequiredKeys<TShape extends Readonly<Record<string, SchemaNodeCarrier>>> = Exclude<keyof TShape, OptionalKeys<TShape>>;

export type InferObjectShape<TShape extends Readonly<Record<string, SchemaNodeCarrier>>> = {
  readonly [K in RequiredKeys<TShape>]: InferSchema<TShape[K]>;
} & {
  readonly [K in OptionalKeys<TShape>]?: InferSchema<TShape[K]>;
};

export interface SchemaDsl {
  readonly string: () => SchemaDef<string>;
  readonly int: () => SchemaDef<number>;
  readonly number: () => SchemaDef<number>;
  readonly boolean: () => SchemaDef<boolean>;
  readonly enum: <const TValues extends readonly (string | number | boolean)[]>(values: TValues) => SchemaDef<TValues[number]>;
  readonly literal: <const TValue extends string | number | boolean>(value: TValue) => SchemaDef<TValue>;
  readonly array: <TItem>(items: SchemaDef<TItem>) => SchemaDef<readonly TItem[]>;
  readonly object: <TShape extends Readonly<Record<string, SchemaNodeCarrier>>>(shape: TShape) => SchemaDef<InferObjectShape<TShape>>;
  readonly ref: (cellId: string) => SchemaDef<string>;
  readonly ioReply: <
    TResource extends keyof ContractIoMap & string,
    TOp extends keyof ContractIoMap[TResource] & string,
    TData = JcsValue extends ContractIoMap[TResource][TOp]["res"] ? JcsObject : ContractIoMap[TResource][TOp]["res"],
  >(
    resourceId: TResource,
    op: TOp,
  ) => SchemaDef<IoReply<TData>>;
  readonly optional: <TInner>(inner: SchemaDef<TInner>) => SchemaDef<TInner | undefined>;
  readonly nullable: <TInner>(inner: SchemaDef<TInner>) => SchemaDef<TInner | null>;
}

export type CellModeOptions =
  | { readonly lifecycle?: "permanent" | undefined }
  | { readonly lifecycle: "ephemeral"; readonly ttlMs: number };

export interface CellLimitsInput {
  readonly turnBudget?: number | undefined;
  readonly wireBytes?: number | undefined;
  readonly onMaxAttempts?: OnMaxAttempts | undefined;
}

export interface StateConfigBuilder<TState> {
  readonly index: (fields: string | readonly string[]) => StateConfigBuilder<TState>;
  readonly upcast: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TState) => StateConfigBuilder<TState>;
}

export interface MessageUpcastStep {
  readonly fromVer: number;
  readonly schema: SchemaNodeCarrier;
  readonly upcast: UpcastStepFn;
}

export interface MessageUpcastBuilder<TPayload> {
  readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStep;
}

export type PrefetchFn<TPayload, TState> = (payload: TPayload, state: TState | null) => JcsObject;

export interface CellMessageSpecBase {
  readonly schema: SchemaNodeCarrier;
  readonly prefetch?: Readonly<Record<string, readonly [string, PrefetchFn<never, never>]>> | undefined;
  readonly requireClean?: boolean | undefined;
  readonly requireRight?: string | undefined;
  readonly transitions?: readonly TransitionPair[] | undefined;
  readonly upcast?: ((u: MessageUpcastBuilder<never>) => MessageUpcastStep) | undefined;
}

export interface CellMessageSpec<TPayload, TState = JcsValue> extends Omit<CellMessageSpecBase, "schema" | "prefetch" | "upcast"> {
  readonly schema: SchemaDef<TPayload>;
  readonly prefetch?: Readonly<Record<string, readonly [string, PrefetchFn<TPayload, TState>]>> | undefined;
  readonly upcast?: ((u: MessageUpcastBuilder<TPayload>) => MessageUpcastStep) | undefined;
}

export type InferMessagePayload<TSpec> = TSpec extends { readonly schema: SchemaDef<infer TPayload> } ? TPayload : JcsValue;

export type InferMessageViews<TSpec, TCellViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews> = TSpec extends {
  readonly prefetch: infer TPrefetch extends Readonly<Record<string, readonly [string, PrefetchFn<never, never>]>>;
}
  ? TCellViews & { readonly [K in keyof TPrefetch]: CellViewSlot<ViewRowOf<TPrefetch[K][0]>> }
  : TCellViews;

export type CellMessageShape = Omit<CellMessageSpecBase, "upcast">;

export type InferMessagesTaint<TMsgs extends Readonly<Record<string, CellMessageShape>>> = true extends {
  [K in keyof TMsgs]: TMsgs[K]["requireClean"] extends true ? false : true;
}[keyof TMsgs]
  ? Taint
  : "clean";

export type PrefetchMap<TState = JcsValue> = Readonly<Record<string, readonly [string, PrefetchFn<JcsObject, TState>]>>;

export type CellHandlersMap<
  TMode extends CellMode,
  TState,
  TMsgs extends Readonly<Record<string, CellMessageShape>>,
  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
  TTaint extends Taint = Taint,
> = {
  readonly [K in keyof TMsgs]: (
    args: CellTurnHandlerArgs<
      TMode,
      TState,
      InferMessagePayload<TMsgs[K]>,
      InferMessageViews<TMsgs[K], TViews>,
      keyof TMsgs & string,
      TTaint,
      ContractSendMap,
      ContractIoMap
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
> {
  readonly schema: SchemaDef<TPayload>;
  readonly requireClean?: boolean | undefined;
  readonly transitions?: readonly TransitionPair[] | undefined;
  readonly handle: (
    args: CellTurnHandlerArgs<TMode, TState, TPayload, TViews, TSelfMsg, TTaint, ContractSendMap, ContractIoMap>,
  ) => readonly EffectLike[];
}

export interface FixtureFactory {
  readonly turn: (spec: CellFixtureTurn) => CellFixtureTurn;
}

export interface CellBuilder<
  TMode extends CellMode,
  TState,
  TMsgs extends Readonly<Record<string, CellMessageShape>>,
  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
  TTaint extends Taint = "clean",
> {
  readonly doc: (text: string) => CellBuilder<TMode, TState, TMsgs, TViews, TTaint>;
  readonly supersedes: (cellId: string) => CellBuilder<TMode, TState, TMsgs, TViews, TTaint>;
  readonly partitioned: (partitionBy: string, opts?: CellModeOptions) => CellBuilder<"partitioned", TState, TMsgs, TViews, TTaint>;
  readonly stateless: (opts?: CellModeOptions) => CellBuilder<"stateless", null, TMsgs, TViews, TTaint>;
  readonly singleton: (opts?: CellModeOptions) => CellBuilder<"singleton", TState, TMsgs, TViews, TTaint>;
  readonly retired: () => CellBuilder<TMode, TState, TMsgs, TViews, TTaint>;
  readonly limits: (limits: CellLimitsInput) => CellBuilder<TMode, TState, TMsgs, TViews, TTaint>;
  readonly prefetch: <const TNextViews extends PrefetchMap<TState>>(
    views: TNextViews,
  ) => CellBuilder<TMode, TState, TMsgs, TViews & { readonly [K in keyof TNextViews]: CellViewSlot<ViewRowOf<TNextViews[K][0]>> }, TTaint>;
  readonly state: TMode extends "stateless"
    ? never
    : <TNextState>(
        schema: SchemaDef<TNextState>,
        configure?: (st: StateConfigBuilder<TNextState>) => StateConfigBuilder<TNextState>,
      ) => CellBuilder<TMode, TNextState, TMsgs, TViews, TTaint>;
  readonly rights: (rights: readonly string[]) => CellBuilder<TMode, TState, TMsgs, TViews, TTaint>;
  readonly messages: <
    const TNextMsgs extends {
      readonly [K in keyof TNextMsgs]: CellMessageSpec<NoInfer<InferMessagePayload<TNextMsgs[K]>>, TState>;
    },
  >(
    messages: TNextMsgs,
  ) => CellBuilder<TMode, TState, TNextMsgs, TViews, InferMessagesTaint<TNextMsgs>>;
  readonly handlers: keyof TMsgs extends never
    ? never
    : (handlers: CellHandlersMap<TMode, TState, TMsgs, TViews, TTaint>) => CellBuilder<TMode, TState, TMsgs, TViews, TTaint>;
  readonly subscribes: <TPayloads>(
    subs: {
      readonly [K in keyof TPayloads]: CellSubscribeSpec<TMode, TState, TPayloads[K], TViews, keyof TMsgs & string, Taint>;
    },
  ) => CellBuilder<TMode, TState, TMsgs, TViews, Taint>;
  readonly fixtures: (fn: (f: FixtureFactory) => readonly CellFixtureTurn[]) => CellBuilder<TMode, TState, TMsgs, TViews, TTaint>;
  readonly build: () => BuiltCellModule;
}

export interface ResourceOpInput {
  readonly method: HttpMethod;
  readonly path: string;
  readonly delivery: IoDeliveryMode;
  readonly idempotencyHeader?: string | undefined;
  readonly req: SchemaNodeCarrier;
  readonly res: SchemaNodeCarrier;
  readonly simMock?: JcsValue | undefined;
}

export interface ResourceBuilder {
  readonly http: (spec: HttpTransportSpec) => ResourceBuilder;
  readonly openapiLock: (spec: OpenApiLockSpec) => ResourceBuilder;
  readonly operations: (ops: Readonly<Record<string, ResourceOpInput>>) => ResourceBuilder;
  readonly webhook: (spec: WebhookSpec) => ResourceBuilder;
  readonly build: () => ResourceSpec;
}

export interface ScenarioBuilder {
  readonly scope: (scopeKey: string) => ScenarioBuilder;
  readonly run: (fn: (t: ScenarioHarness) => void) => ScenarioSpec;
}
