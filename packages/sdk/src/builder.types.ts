import type {
  BuiltCellModule,
  CellFixtureTurn,
  CellLimits,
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
  readonly io_reply: <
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
  readonly doc: TPhase["has_doc"] extends false
    ? (
        text: string,
      ) => CellBuilder<
        TCellId,
        TMode,
        TState,
        TMsgs,
        TSubs,
        TViews,
        Omit<TPhase, "has_doc"> & PatchPhase<CellBuildPhase, { readonly has_doc: true }>,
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
  readonly limits: (limits: CellLimits) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase, TPartitionBy>;
  readonly rights: (rights: readonly TypedCellRight[]) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase, TPartitionBy>;
  readonly partitioned: TPhase["mode_set"] extends false
    ? <const TKey extends string>(
        partitionBy: TKey,
      ) => CellBuilder<
        TCellId,
        "partitioned",
        null,
        TMsgs,
        TSubs,
        TViews,
        Omit<TPhase, "mode_set" | "partition_key_satisfied"> &
          PatchPhase<CellBuildPhase, { readonly mode_set: true; readonly partition_key_satisfied: false }>,
        TKey
      >
    : never;
  readonly stateless: TPhase["mode_set"] extends false
    ? () => CellBuilder<
        TCellId,
        "stateless",
        null,
        TMsgs,
        TSubs,
        TViews,
        Omit<TPhase, "mode_set" | "has_state"> & PatchPhase<CellBuildPhase, { readonly mode_set: true; readonly has_state: true }>,
        TPartitionBy
      >
    : never;
  readonly singleton: TPhase["mode_set"] extends false
    ? () => CellBuilder<
        TCellId,
        "singleton",
        null,
        TMsgs,
        TSubs,
        TViews,
        Omit<TPhase, "mode_set"> & PatchPhase<CellBuildPhase, { readonly mode_set: true }>,
        TPartitionBy
      >
    : never;
  readonly state: TPhase["mode_set"] extends true
    ? TPhase["has_state"] extends false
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
          Omit<TPhase, "has_state" | "partition_key_satisfied"> &
            PatchPhase<
              CellBuildPhase,
              {
                readonly has_state: true;
                readonly partition_key_satisfied: TMode extends "partitioned" ? PartitionKeyIn<TNextState, TPartitionBy> : true;
              }
            >,
          TPartitionBy
        >
      : never
    : never;
  readonly prefetch: TPhase["has_state"] extends true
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
  readonly messages: TPhase["has_state"] extends true
    ? TPhase["has_messages"] extends false
      ? <const TNextMsgs extends Readonly<Record<string, CellMessageSpec<unknown>>>>(
          messages: TNextMsgs,
        ) => CellBuilder<
          TCellId,
          TMode,
          TState,
          TNextMsgs,
          TSubs,
          TViews,
          Omit<TPhase, "has_messages" | "partition_key_satisfied"> &
            PatchPhase<
              CellBuildPhase,
              {
                readonly has_messages: true;
                readonly partition_key_satisfied: TMode extends "partitioned"
                  ? TPhase["partition_key_satisfied"] extends true
                    ? true
                    : PartitionKeyInMessages<TNextMsgs, TPartitionBy>
                  : true;
              }
            >,
          TPartitionBy
        >
      : never
    : never;
  readonly handlers: TPhase["has_messages"] extends true
    ? TPhase["has_handlers"] extends false
      ? (
          handlers: CellHandlersMap<TMode, TState, TMsgs, TViews, TCellId>,
        ) => CellBuilder<
          TCellId,
          TMode,
          TState,
          TMsgs,
          TSubs,
          TViews,
          Omit<TPhase, "has_handlers"> & PatchPhase<CellBuildPhase, { readonly has_handlers: true }>,
          TPartitionBy
        >
      : never
    : never;
  readonly subscribes: TPhase["has_state"] extends true
    ? TPhase["has_subscribes"] extends false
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
          Omit<TPhase, "has_subscribes" | "partition_key_satisfied"> &
            PatchPhase<
              CellBuildPhase,
              {
                readonly has_subscribes: true;
                readonly partition_key_satisfied: TMode extends "partitioned"
                  ? TPhase["partition_key_satisfied"] extends true
                    ? true
                    : PartitionKeyInSubscribes<TSubPayloads, TPartitionBy>
                  : true;
              }
            >,
          TPartitionBy
        >
      : never
    : never;
  readonly fixtures: TPhase["has_state"] extends true
    ? TPhase["has_fixtures"] extends false
      ? (
          fn: (f: FixtureFactory<TMode, TState, TMsgs, TSubs>) => readonly CellFixtureTurn[],
        ) => CellBuilder<
          TCellId,
          TMode,
          TState,
          TMsgs,
          TSubs,
          TViews,
          Omit<TPhase, "has_fixtures"> & PatchPhase<CellBuildPhase, { readonly has_fixtures: true }>,
          TPartitionBy
        >
      : never
    : never;
  readonly build: TPhase["partition_key_satisfied"] extends true
    ? TPhase["has_doc"] extends true
      ? TPhase["mode_set"] extends true
        ? TPhase["has_state"] extends true
          ? TPhase["has_fixtures"] extends true
            ? TPhase["has_messages"] extends true
              ? TPhase["has_handlers"] extends true
                ? () => BuiltCellModule
                : never
              : TPhase["has_subscribes"] extends true
                ? () => BuiltCellModule
                : never
            : never
          : never
        : never
      : never
    : never;
}
