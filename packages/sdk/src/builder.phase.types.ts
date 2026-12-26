import type {
  CellFixtureTurn,
  CellIoOperationShape,
  CellMode,
  CellTurnHandlerArgs,
  CellViewSlot,
  EffectLike,
  JcsObject,
  JcsValue,
  PrefetchParamBinding,
  SchemaDef,
  SchemaNode,
  Taint,
  TransitionPair,
  UpcastStepFn,
} from "@capcli/protocol";
import type { CellMessages, CellStates, ExternalViews, IoOperations, TopicMessages, Views } from "./contracts.types.js";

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

/**
 * External provider views, disjoint from `ContractViewsMap` by construction:
 * any key also declared as a SQL view is stripped here, and
 * `PrefetchSlotAny` ranges over `ContractViewsMap` only.
 */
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
  | `view:${keyof ContractViewsMap & string}`
  | `view:${keyof ContractExternalViewsMap & string}`;

export type EmptyViews = Readonly<Record<never, CellViewSlot>>;

export type ViewRowOf<TViewName extends string> = TViewName extends keyof ContractViewsMap ? ContractViewsMap[TViewName]["row"] : JcsObject;

export type ViewParamsOf<TViewName extends string> = TViewName extends keyof ContractViewsMap
  ? ContractViewsMap[TViewName]["params"]
  : JcsObject;

export interface SchemaNodeCarrier {
  readonly node: SchemaNode;
}

export interface MessageUpcastStep<TPayload = JcsValue> {
  readonly fromVer: number;
  readonly schema: SchemaNodeCarrier;
  readonly upcast: UpcastStepFn;
  readonly steps?: readonly { readonly fromVer: number; readonly upcast: UpcastStepFn }[] | undefined;
  readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStep<TPayload>;
}

export interface MessageUpcastBuilder<TPayload> {
  readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStep<TPayload>;
}

/**
 * Prefetch params as explicit bind descriptors, keyed by the view's param
 * names: `{ account_id: bind.payload("buyer_account_id") }`. The descriptor
 * is plain manifest data; nothing is probed by executing caller code.
 */
export type PrefetchParams<TParams> = { readonly [K in keyof TParams]: PrefetchParamBinding };

/** Scalar a view param can bind to: the only values a prefetch param may resolve to. */
export type PrefetchScalar = string | number | boolean | null;

export interface PayloadPrefetchBinding {
  readonly source: "payload";
  readonly path: string;
  readonly fallback?: PrefetchScalar | undefined;
}

export interface StatePrefetchBinding {
  readonly source: "state";
  readonly path: string;
  readonly fallback?: PrefetchScalar | undefined;
}

export interface ConstPrefetchBinding {
  readonly source: "const";
  readonly value: PrefetchScalar;
}

/** Explicit prefetch descriptor factory surface; `bind` in prefetch-bind.core.ts implements it. */
export interface PrefetchBind {
  readonly payload: (path: string, fallback?: PrefetchScalar) => PayloadPrefetchBinding;
  readonly state: (path: string, fallback?: PrefetchScalar) => StatePrefetchBinding;
  readonly const: (value: PrefetchScalar) => ConstPrefetchBinding;
}

export type PrefetchSlotEntry<TViewId extends string = string> = readonly [TViewId, PrefetchParams<ViewParamsOf<TViewId>>];

export type PrefetchSlotAny = {
  readonly [V in keyof ContractViewsMap & string]: PrefetchSlotEntry<V>;
}[keyof ContractViewsMap & string];

/**
 * Builder-facing message spec: camelCase throughout. Normalization to the
 * snake_case manifest (`require_clean`, `require_right`) happens once, in
 * `cell-normalize.core.ts`.
 */
export interface CellMessageSpecBase {
  readonly schema: SchemaNodeCarrier;
  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry>> | undefined;
  readonly requireClean?: boolean | undefined;
  readonly requireRight?: string | undefined;
  readonly transitions?: readonly TransitionPair[] | undefined;
  readonly upcast?: ((u: MessageUpcastBuilder<JcsValue>) => MessageUpcastStep) | undefined;
}

export interface CellMessageSpec<TPayload> extends Omit<CellMessageSpecBase, "schema" | "prefetch" | "upcast"> {
  readonly schema: SchemaDef<TPayload>;
  readonly prefetch?: Readonly<Record<string, PrefetchSlotAny>> | undefined;
  readonly upcast?: ((u: MessageUpcastBuilder<TPayload>) => MessageUpcastStep<TPayload>) | undefined;
}

export type InferMessagePayload<TSpec> = TSpec extends { readonly schema: SchemaDef<infer TPayload> } ? TPayload : JcsValue;

export type InferMessageViews<TSpec, TCellViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews> = TSpec extends {
  readonly prefetch: infer TPrefetch extends Readonly<Record<string, readonly [string, unknown]>>;
}
  ? TCellViews & { readonly [K in keyof TPrefetch]: CellViewSlot<ViewRowOf<TPrefetch[K][0] & string>> }
  : TCellViews;

export type CellMessageShape = Omit<CellMessageSpecBase, "upcast">;

export interface CellSubscribeShape {
  readonly schema: SchemaNodeCarrier;
  readonly requireClean?: boolean | undefined;
  readonly transitions?: readonly TransitionPair[] | undefined;
}

export type InferHandlerTaint<TSpec> = TSpec extends { readonly requireClean: true } ? "clean" : Taint;

export type PrefetchMap = Readonly<Record<string, PrefetchSlotAny>>;

export type CellHandlersMap<
  TMode extends CellMode,
  TState,
  TMsgs extends Readonly<Record<string, CellMessageShape>>,
  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
  TCellId extends string = string,
> = {
  readonly [K in keyof TMsgs]: (
    args: CellTurnHandlerArgs<
      TMode,
      TState,
      InferMessagePayload<TMsgs[K]>,
      InferMessageViews<TMsgs[K], TViews>,
      keyof TMsgs & string,
      InferHandlerTaint<TMsgs[K]>,
      ContractSendMap,
      ContractIoMap,
      TCellId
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
  readonly requireClean?: boolean | undefined;
  readonly transitions?: readonly TransitionPair[] | undefined;
  readonly handle: (
    args: CellTurnHandlerArgs<TMode, TState, NoInfer<TPayload>, TViews, TSelfMsg, TTaint, ContractSendMap, ContractIoMap, TCellId>,
  ) => readonly EffectLike[];
}

export type InferFixturePrefetch<TSpec> = TSpec extends {
  readonly prefetch: infer TPrefetch extends Readonly<Record<string, readonly [string, unknown]>>;
}
  ? { readonly [K in keyof TPrefetch]?: { readonly items: readonly ViewRowOf<TPrefetch[K][0] & string>[] } }
  : Readonly<Record<string, { readonly items: readonly JcsObject[] }>>;

export interface FixtureFactory<
  TMode extends CellMode,
  TState,
  TMsgs extends Readonly<Record<string, CellMessageShape>>,
  TSubs extends Readonly<Record<string, CellSubscribeShape>>,
> {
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
    > & { readonly schemaVer?: TSchemaVer | undefined },
  ) => CellFixtureTurn;
}

export type PartitionKeyIn<TShape, TKey extends string> = string extends TKey ? true : TKey extends keyof TShape ? true : false;

export type PartitionKeyInMessages<TMsgs extends Readonly<Record<string, CellMessageShape>>, TKey extends string> = true extends {
  readonly [K in keyof TMsgs]: PartitionKeyIn<InferMessagePayload<TMsgs[K]>, TKey>;
}[keyof TMsgs]
  ? true
  : false;

/** Subscribe-payload parity with messages: a partitioned cell's key may live in a topic payload. */
export type PartitionKeyInSubscribes<TSubPayloads, TKey extends string> = true extends {
  readonly [K in keyof TSubPayloads]: PartitionKeyIn<TSubPayloads[K], TKey>;
}[keyof TSubPayloads]
  ? true
  : false;

export interface CellBuildPhase {
  readonly hasDoc: boolean;
  readonly modeSet: boolean;
  readonly hasState: boolean;
  readonly hasMessages: boolean;
  readonly hasHandlers: boolean;
  readonly hasSubscribes: boolean;
  readonly hasFixtures: boolean;
  readonly partitionKeySatisfied: boolean;
}

export type InitialCellPhase = {
  readonly [K in keyof CellBuildPhase]: K extends "partitionKeySatisfied" ? true : false;
};

export type SetPhase<TPhase extends CellBuildPhase, TPatch extends Partial<CellBuildPhase>> = {
  readonly hasDoc: TPatch["hasDoc"] extends boolean ? TPatch["hasDoc"] : TPhase["hasDoc"];
  readonly modeSet: TPatch["modeSet"] extends boolean ? TPatch["modeSet"] : TPhase["modeSet"];
  readonly hasState: TPatch["hasState"] extends boolean ? TPatch["hasState"] : TPhase["hasState"];
  readonly hasMessages: TPatch["hasMessages"] extends boolean ? TPatch["hasMessages"] : TPhase["hasMessages"];
  readonly hasHandlers: TPatch["hasHandlers"] extends boolean ? TPatch["hasHandlers"] : TPhase["hasHandlers"];
  readonly hasSubscribes: TPatch["hasSubscribes"] extends boolean ? TPatch["hasSubscribes"] : TPhase["hasSubscribes"];
  readonly hasFixtures: TPatch["hasFixtures"] extends boolean ? TPatch["hasFixtures"] : TPhase["hasFixtures"];
  readonly partitionKeySatisfied: TPatch["partitionKeySatisfied"] extends boolean
    ? TPatch["partitionKeySatisfied"]
    : TPhase["partitionKeySatisfied"];
};

export type StateIndexPath<TState, TDepth extends readonly 0[] = []> = TState extends Readonly<Record<string, unknown>>
  ? {
      [K in keyof TState & string]: TDepth["length"] extends 3
        ? K
        : K | `${K}.${StateIndexPath<NonNullable<TState[K]>, [...TDepth, 0]> & string}`;
    }[keyof TState & string]
  : never;

export interface StateConfigBuilder<TState> {
  readonly index: (fields: StateIndexPath<TState> | readonly StateIndexPath<TState>[]) => StateConfigBuilder<TState>;
  readonly upcast: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TState) => StateConfigBuilder<TState>;
}

export type TopicKey = `topic.${string}`;
