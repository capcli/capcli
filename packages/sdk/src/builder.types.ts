import type {
  BuiltCellModule,
  CellFixtureTurn,
  CellMode,
  CellViewSlot,
  InferSchema,
  Int,
  IoReply,
  JcsObject,
  JcsValue,
  PatchPhase,
  SchemaDef,
  SchemaLiteral,
  Taint,
} from "@capcli/protocol";
import type {
  CellBuildPhase,
  CellHandlersMap,
  CellMessageMap,
  CellMessageSpec,
  CellSubscribeMap,
  CellSubscribeSpec,
  ContractCellId,
  ContractIoMap,
  ContractIoRes,
  EmptyViews,
  FixtureFactory,
  InitialCellPhase,
  PartitionKeyIn,
  PartitionKeyInMessages,
  PartitionKeyInSubscribes,
  PrefetchMap,
  SchemaNodeCarrier,
  StateConfigBuilder,
  TopicKey,
  TypedCellRight,
  ViewRowOf,
} from "./builder.phase.types.js";

export type SchemaCompositeArg =
  | SchemaNodeCarrier
  | SchemaLiteral
  | readonly [SchemaLiteral, ...SchemaLiteral[]]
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
  readonly int: () => SchemaDef<Int>;
  readonly number: () => SchemaDef<number>;
  readonly boolean: () => SchemaDef<boolean>;
  readonly enum: <const TValues extends readonly [SchemaLiteral, ...SchemaLiteral[]]>(values: TValues) => SchemaDef<TValues[number]>;
  readonly literal: <const TValue extends SchemaLiteral>(value: TValue) => SchemaDef<TValue>;
  readonly array: <TItem>(items: SchemaDef<TItem>) => SchemaDef<readonly TItem[]>;
  readonly object: <TShape extends Readonly<Record<string, SchemaNodeCarrier>>>(shape: TShape) => SchemaDef<InferObjectShape<TShape>>;
  readonly ref: (cellId: ContractCellId) => SchemaDef<string>;
  readonly ioReply: <
    TResource extends keyof ContractIoMap & string,
    TOp extends keyof ContractIoMap[TResource] & string,
    TData = JcsValue extends ContractIoRes<TResource, TOp> ? JcsObject : ContractIoRes<TResource, TOp>,
  >(
    resourceId: TResource,
    op: TOp,
  ) => SchemaDef<IoReply<TData>>;
  readonly opaque: () => SchemaDef<JcsObject>;
  readonly optional: <TInner>(inner: SchemaDef<TInner>) => SchemaDef<TInner | undefined>;
  readonly nullable: <TInner>(inner: SchemaDef<TInner>) => SchemaDef<TInner | null>;
}

export interface CellLimitsInput {
  readonly turnBudget?: number | undefined;
}

export interface CellBuilder<
  TCellId extends string,
  TMode extends CellMode,
  TState,
  TMsgs extends CellMessageMap,
  TSubs extends CellSubscribeMap = Readonly<Record<never, never>>,
  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
  TPhase extends CellBuildPhase = InitialCellPhase,
  TPartitionBy extends string = string,
> {
  readonly doc: TPhase["hasDoc"] extends false
    ? (
        text: string,
      ) => CellBuilder<
        TCellId,
        TMode,
        TState,
        TMsgs,
        TSubs,
        TViews,
        Omit<TPhase, "hasDoc"> & PatchPhase<CellBuildPhase, { readonly hasDoc: true }>,
        TPartitionBy
      >
    : never;
  readonly summary: (text: string) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase, TPartitionBy>;
  readonly meta: (
    key: string,
    value: string | number | boolean,
  ) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase, TPartitionBy>;
  readonly supersedes: (cellId: string) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase, TPartitionBy>;
  readonly retired: () => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase, TPartitionBy>;
  readonly limits: (limits: CellLimitsInput) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase, TPartitionBy>;
  readonly rights: (rights: readonly TypedCellRight[]) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase, TPartitionBy>;
  readonly partitioned: TPhase["modeSet"] extends false
    ? <const TKey extends string>(
        partitionBy: TKey,
      ) => CellBuilder<
        TCellId,
        "partitioned",
        null,
        TMsgs,
        TSubs,
        TViews,
        Omit<TPhase, "modeSet" | "partitionKeySatisfied"> &
          PatchPhase<CellBuildPhase, { readonly modeSet: true; readonly partitionKeySatisfied: false }>,
        TKey
      >
    : never;
  readonly stateless: TPhase["modeSet"] extends false
    ? () => CellBuilder<
        TCellId,
        "stateless",
        null,
        TMsgs,
        TSubs,
        TViews,
        Omit<TPhase, "modeSet" | "hasState"> & PatchPhase<CellBuildPhase, { readonly modeSet: true; readonly hasState: true }>,
        TPartitionBy
      >
    : never;
  readonly singleton: TPhase["modeSet"] extends false
    ? () => CellBuilder<
        TCellId,
        "singleton",
        null,
        TMsgs,
        TSubs,
        TViews,
        Omit<TPhase, "modeSet"> & PatchPhase<CellBuildPhase, { readonly modeSet: true }>,
        TPartitionBy
      >
    : never;
  readonly state: TPhase["modeSet"] extends true
    ? TPhase["hasState"] extends false
      ? <TNextState>(
          schema: SchemaDef<TNextState>,
          configure?: (st: StateConfigBuilder<TNextState>) => StateConfigBuilder<TNextState>,
        ) => CellBuilder<
          TCellId,
          TMode,
          TNextState,
          TMsgs,
          TSubs,
          TViews,
          Omit<TPhase, "hasState" | "partitionKeySatisfied"> &
            PatchPhase<
              CellBuildPhase,
              {
                readonly hasState: true;
                readonly partitionKeySatisfied: TMode extends "partitioned" ? PartitionKeyIn<TNextState, TPartitionBy> : true;
              }
            >,
          TPartitionBy
        >
      : never
    : never;
  readonly prefetch: TPhase["hasState"] extends true
    ? <const TNextViews extends PrefetchMap>(
        views: TNextViews,
      ) => CellBuilder<
        TCellId,
        TMode,
        TState,
        TMsgs,
        TSubs,
        TViews & { readonly [K in keyof TNextViews]: CellViewSlot<ViewRowOf<TNextViews[K][0]>> },
        TPhase,
        TPartitionBy
      >
    : never;
  readonly messages: TPhase["hasState"] extends true
    ? TPhase["hasMessages"] extends false
      ? <const TNextMsgs extends Readonly<Record<string, CellMessageSpec<unknown>>>>(
          messages: TNextMsgs,
        ) => CellBuilder<
          TCellId,
          TMode,
          TState,
          TNextMsgs,
          TSubs,
          TViews,
          Omit<TPhase, "hasMessages" | "partitionKeySatisfied"> &
            PatchPhase<
              CellBuildPhase,
              {
                readonly hasMessages: true;
                readonly partitionKeySatisfied: TMode extends "partitioned"
                  ? TPhase["partitionKeySatisfied"] extends true
                    ? true
                    : PartitionKeyInMessages<TNextMsgs, TPartitionBy>
                  : true;
              }
            >,
          TPartitionBy
        >
      : never
    : never;
  readonly handlers: TPhase["hasMessages"] extends true
    ? TPhase["hasHandlers"] extends false
      ? (
          handlers: CellHandlersMap<TMode, TState, TMsgs, TViews, TCellId>,
        ) => CellBuilder<
          TCellId,
          TMode,
          TState,
          TMsgs,
          TSubs,
          TViews,
          Omit<TPhase, "hasHandlers"> & PatchPhase<CellBuildPhase, { readonly hasHandlers: true }>,
          TPartitionBy
        >
      : never
    : never;
  readonly subscribes: TPhase["hasState"] extends true
    ? TPhase["hasSubscribes"] extends false
      ? <TSubPayloads>(
          subs: {
            readonly [K in keyof TSubPayloads]: K extends TopicKey
              ? CellSubscribeSpec<TMode, TState, TSubPayloads[K], TViews, keyof TMsgs & string, Taint, TCellId>
              : never;
          },
        ) => CellBuilder<
          TCellId,
          TMode,
          TState,
          TMsgs,
          { readonly [K in keyof TSubPayloads & TopicKey]: { readonly schema: SchemaDef<TSubPayloads[K]> } },
          TViews,
          Omit<TPhase, "hasSubscribes" | "partitionKeySatisfied"> &
            PatchPhase<
              CellBuildPhase,
              {
                readonly hasSubscribes: true;
                readonly partitionKeySatisfied: TMode extends "partitioned"
                  ? TPhase["partitionKeySatisfied"] extends true
                    ? true
                    : PartitionKeyInSubscribes<TSubPayloads, TPartitionBy>
                  : true;
              }
            >,
          TPartitionBy
        >
      : never
    : never;
  readonly fixtures: TPhase["hasState"] extends true
    ? TPhase["hasFixtures"] extends false
      ? (
          fn: (f: FixtureFactory<TMode, TState, TMsgs, TSubs>) => readonly CellFixtureTurn[],
        ) => CellBuilder<
          TCellId,
          TMode,
          TState,
          TMsgs,
          TSubs,
          TViews,
          Omit<TPhase, "hasFixtures"> & PatchPhase<CellBuildPhase, { readonly hasFixtures: true }>,
          TPartitionBy
        >
      : never
    : never;
  readonly build: TPhase["partitionKeySatisfied"] extends true
    ? TPhase["hasDoc"] extends true
      ? TPhase["modeSet"] extends true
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
        : never
      : never
    : never;
}
