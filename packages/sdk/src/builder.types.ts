import type {
  BuiltCellModule,
  CellFixtureTurn,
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
  TransitionPair,
  UpcastStepFn,
  WebhookSpec,
} from "@capcli/protocol";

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
  readonly ioReply: <TData = JcsObject>(resourceId: string, op: string) => SchemaDef<IoReply<TData>>;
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

export type InferMessageViews<TSpec> = TSpec extends {
  readonly prefetch: infer TPrefetch extends Readonly<Record<string, readonly [string, PrefetchFn<never, never>]>>;
}
  ? { readonly [K in keyof TPrefetch]: CellViewSlot }
  : Readonly<Record<string, CellViewSlot>>;

export type CellMessageShape = Omit<CellMessageSpecBase, "upcast">;

export type PrefetchMap<TState = JcsValue> = Readonly<Record<string, readonly [string, PrefetchFn<JcsObject, TState>]>>;

export type CellHandlersMap<TMode extends CellMode, TState, TMsgs extends Readonly<Record<string, CellMessageShape>>> = {
  readonly [K in keyof TMsgs]: (
    args: CellTurnHandlerArgs<TMode, TState, InferMessagePayload<TMsgs[K]>, InferMessageViews<TMsgs[K]>>,
  ) => readonly EffectLike[];
};

export interface CellSubscribeSpec<TMode extends CellMode, TState, TPayload> {
  readonly schema: SchemaDef<TPayload>;
  readonly requireClean?: boolean | undefined;
  readonly transitions?: readonly TransitionPair[] | undefined;
  readonly handle: (args: CellTurnHandlerArgs<TMode, TState, TPayload>) => readonly EffectLike[];
}

export interface FixtureFactory {
  readonly turn: (spec: CellFixtureTurn) => CellFixtureTurn;
}

export interface CellBuilder<TMode extends CellMode, TState, TMsgs extends Readonly<Record<string, CellMessageShape>>> {
  readonly doc: (text: string) => CellBuilder<TMode, TState, TMsgs>;
  readonly supersedes: (cellId: string) => CellBuilder<TMode, TState, TMsgs>;
  readonly partitioned: (partitionBy: string, opts?: CellModeOptions) => CellBuilder<"partitioned", TState, TMsgs>;
  readonly stateless: (opts?: CellModeOptions) => CellBuilder<"stateless", null, TMsgs>;
  readonly singleton: (opts?: CellModeOptions) => CellBuilder<"singleton", TState, TMsgs>;
  readonly retired: () => CellBuilder<TMode, TState, TMsgs>;
  readonly limits: (limits: CellLimitsInput) => CellBuilder<TMode, TState, TMsgs>;
  readonly prefetch: (views: PrefetchMap<TState>) => CellBuilder<TMode, TState, TMsgs>;
  readonly state: <TNextState>(
    schema: SchemaDef<TNextState>,
    configure?: (st: StateConfigBuilder<TNextState>) => StateConfigBuilder<TNextState>,
  ) => CellBuilder<TMode, TNextState, TMsgs>;
  readonly rights: (rights: readonly string[]) => CellBuilder<TMode, TState, TMsgs>;
  readonly messages: <
    const TNextMsgs extends {
      readonly [K in keyof TNextMsgs]: CellMessageSpec<NoInfer<InferMessagePayload<TNextMsgs[K]>>, TState>;
    },
  >(
    messages: TNextMsgs,
  ) => CellBuilder<TMode, TState, TNextMsgs>;
  readonly handlers: (handlers: CellHandlersMap<TMode, TState, TMsgs>) => CellBuilder<TMode, TState, TMsgs>;
  readonly subscribes: <TPayloads>(
    subs: {
      readonly [K in keyof TPayloads]: CellSubscribeSpec<TMode, TState, TPayloads[K]>;
    },
  ) => CellBuilder<TMode, TState, TMsgs>;
  readonly fixtures: (fn: (f: FixtureFactory) => readonly CellFixtureTurn[]) => CellBuilder<TMode, TState, TMsgs>;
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
