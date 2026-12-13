import type { BuiltCellModule, CellFixtureTurn, CellMode, CellViewSlot, InferSchema, IoReply, JcsObject, JcsValue, OnMaxAttempts, SchemaDef, Taint } from "@capcli/contracts";
import type { CellBuildPhaseDef, CellHandlersMapDef, CellMessageShapeDef, CellMessageSpecBaseDef, CellMessageSpecDef, CellSubscribeShapeDef, CellSubscribeSpecDef, ContractIoMapDef, ContractSendMapDef, ContractViewsMapDef, EmptyViewsDef, FixtureFactoryDef, InferHandlerTaintDef, InferMessagePayloadDef, InferMessageViewsDef, InitialCellPhaseDef, MessageUpcastBuilderDef, MessageUpcastStepDef, PrefetchFnDef, PrefetchMapDef, PrefetchSlotEntryDef, SchemaNodeCarrierDef, SetPhase, ViewParamsOfDef, ViewRowOfDef } from "./builder.phase.types";

export type ContractSendMap = Readonly<ContractSendMapDef>;

export type ContractIoMap = Readonly<ContractIoMapDef>;

export type ContractViewsMap = Readonly<ContractViewsMapDef>;

export type EmptyViews = Readonly<EmptyViewsDef>;

export type ViewRowOf<TViewName extends string> = ViewRowOfDef<TViewName>;

export type ViewParamsOf<TViewName extends string> = ViewParamsOfDef<TViewName>;

export type SchemaNodeCarrier = Readonly<SchemaNodeCarrierDef>;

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

export type MessageUpcastStep<TPayload = JcsValue> = MessageUpcastStepDef<TPayload>;

export type MessageUpcastBuilder<TPayload> = MessageUpcastBuilderDef<TPayload>;

export type PrefetchFn<TPayload, TState, TParams extends JcsObject = JcsObject> = PrefetchFnDef<TPayload, TState, TParams>;

export type PrefetchSlotEntry<TPayload, TState, TViewId extends keyof ContractViewsMap & string = keyof ContractViewsMap & string> = PrefetchSlotEntryDef<TPayload, TState, TViewId>;

export type CellMessageSpecBase = Readonly<CellMessageSpecBaseDef>;

export type CellMessageSpec<TPayload, TState = JcsValue> = CellMessageSpecDef<TPayload, TState>;

export type InferMessagePayload<TSpec> = InferMessagePayloadDef<TSpec>;

export type InferMessageViews<TSpec, TCellViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews> = InferMessageViewsDef<TSpec, TCellViews>;

export type CellMessageShape = Readonly<CellMessageShapeDef>;

export type CellSubscribeShape = Readonly<CellSubscribeShapeDef>;

export type InferHandlerTaint<TSpec> = InferHandlerTaintDef<TSpec>;

export type PrefetchMap<TState = JcsValue> = PrefetchMapDef<TState>;

export type CellHandlersMap<
  TMode extends CellMode,
  TState,
  TMsgs extends Readonly<Record<string, CellMessageShape>>,
  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
  TCellId extends string = string,
> = CellHandlersMapDef<TMode, TState, TMsgs, TViews, TCellId>;

export type TopicKey = `topic.${string}`;

export type CellSubscribeSpec<
  TMode extends CellMode,
  TState,
  TPayload,
  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
  TSelfMsg extends string = string,
  TTaint extends Taint = Taint,
  TCellId extends string = string,
> = CellSubscribeSpecDef<TMode, TState, TPayload, TViews, TSelfMsg, TTaint, TCellId>;

export type FixtureFactory<
  TMode extends CellMode,
  TState,
  TMsgs extends Readonly<Record<string, CellMessageShape>>,
  TSubs extends Readonly<Record<string, CellSubscribeShape>>,
> = FixtureFactoryDef<TMode, TState, TMsgs, TSubs>;

export type CellBuildPhase = Readonly<CellBuildPhaseDef>;

export type InitialCellPhase = Readonly<InitialCellPhaseDef>;

export interface CellBuilder<
  TCellId extends string,
  TMode extends CellMode,
  TState,
  TMsgs extends Readonly<Record<string, CellMessageShape>>,
  TSubs extends Readonly<Record<string, CellSubscribeShape>> = Readonly<Record<never, never>>,
  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
  TPhase extends CellBuildPhase = InitialCellPhase,
> {
  readonly doc: (text: string) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
  readonly supersedes: (cellId: string) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
  readonly retired: () => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
  readonly limits: (limits: CellLimitsInput) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
  readonly rights: (rights: readonly string[]) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
  readonly partitioned: TPhase["modeSet"] extends false
    ? (
        partitionBy: string,
        opts?: CellModeOptions,
      ) => CellBuilder<TCellId, "partitioned", null, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly modeSet: true }>>
    : never;
  readonly stateless: TPhase["modeSet"] extends false
    ? (
        opts?: CellModeOptions,
      ) => CellBuilder<
        TCellId,
        "stateless",
        null,
        TMsgs,
        TSubs,
        TViews,
        SetPhase<TPhase, { readonly modeSet: true; readonly hasState: true }>
      >
    : never;
  readonly singleton: TPhase["modeSet"] extends false
    ? (
        opts?: CellModeOptions,
      ) => CellBuilder<TCellId, "singleton", null, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly modeSet: true }>>
    : never;
  readonly state: TPhase["modeSet"] extends true
    ? TPhase["hasState"] extends false
      ? <TNextState>(
          schema: SchemaDef<TNextState>,
          configure?: (st: StateConfigBuilder<TNextState>) => StateConfigBuilder<TNextState>,
        ) => CellBuilder<TCellId, TMode, TNextState, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly hasState: true }>>
      : never
    : never;
  readonly prefetch: TPhase["hasState"] extends true
    ? <const TNextViews extends PrefetchMap<TState>>(
        views: TNextViews,
      ) => CellBuilder<
        TCellId,
        TMode,
        TState,
        TMsgs,
        TSubs,
        TViews & { readonly [K in keyof TNextViews]: CellViewSlot<ViewRowOf<TNextViews[K][0]>> },
        TPhase
      >
    : never;
  readonly messages: TPhase["hasState"] extends true
    ? TPhase["hasMessages"] extends false
      ? <
          const TNextMsgs extends {
            readonly [K in keyof TNextMsgs]: CellMessageSpec<NoInfer<InferMessagePayload<TNextMsgs[K]>>, TState>;
          },
        >(
          messages: TNextMsgs,
        ) => CellBuilder<TCellId, TMode, TState, TNextMsgs, TSubs, TViews, SetPhase<TPhase, { readonly hasMessages: true }>>
      : never
    : never;
  readonly handlers: TPhase["hasMessages"] extends true
    ? TPhase["hasHandlers"] extends false
      ? (
          handlers: CellHandlersMap<TMode, TState, TMsgs, TViews, TCellId>,
        ) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly hasHandlers: true }>>
      : never
    : never;
  readonly subscribes: TPhase["hasState"] extends true
    ? TPhase["hasSubscribes"] extends false
      ? <TSubPayloads>(subs: {
          readonly [K in keyof TSubPayloads]: K extends TopicKey
            ? CellSubscribeSpec<TMode, TState, TSubPayloads[K], TViews, keyof TMsgs & string, Taint, TCellId>
            : never;
        }) => CellBuilder<
          TCellId,
          TMode,
          TState,
          TMsgs,
          { readonly [K in keyof TSubPayloads & TopicKey]: { readonly schema: SchemaDef<TSubPayloads[K]> } },
          TViews,
          SetPhase<TPhase, { readonly hasSubscribes: true }>
        >
      : never
    : never;
  readonly fixtures: TPhase["hasState"] extends true
    ? TPhase["hasFixtures"] extends false
      ? (
          fn: (f: FixtureFactory<TMode, TState, TMsgs, TSubs>) => readonly CellFixtureTurn[],
        ) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly hasFixtures: true }>>
      : never
    : never;
  readonly build: TPhase["modeSet"] extends true
    ? TPhase["hasState"] extends true
      ? TPhase["hasFixtures"] extends true
        ? TPhase["hasMessages"] extends true
          ? TPhase["hasHandlers"] extends true
            ? () => BuiltCellModule
            : never
          : TPhase["hasSubscribes"] extends true
            ? () => BuiltCellModule
            : never
        : never
      : never
    : never;
}
