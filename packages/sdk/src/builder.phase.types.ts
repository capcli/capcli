import type {
  CellContext,
  CellFixtureTurn,
  CellIoOperationShape,
  CellMessageManifest,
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
  readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStep<TPayload>;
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

export type PrefetchSlotAny = {
  readonly [V in keyof ContractViewsMap & string]: PrefetchSlotEntry<V>;
}[keyof ContractViewsMap & string];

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

type PrefetchOf<TSpec> = TSpec extends {
  readonly prefetch: infer TPrefetch extends Readonly<Record<string, readonly [string, unknown]>>;
}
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

export type PrefetchMap = Readonly<Record<string, PrefetchSlotAny>>;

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
    > & { readonly schemaVer?: TSchemaVer | undefined },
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

export interface CellBuildPhase {
  readonly has_doc: boolean;
  readonly mode_set: boolean;
  readonly has_state: boolean;
  readonly has_messages: boolean;
  readonly has_handlers: boolean;
  readonly has_subscribes: boolean;
  readonly has_fixtures: boolean;
  readonly partition_key_satisfied: boolean;
}

export type InitialCellPhase = {
  readonly [K in keyof CellBuildPhase]: K extends "partition_key_satisfied" ? true : false;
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
