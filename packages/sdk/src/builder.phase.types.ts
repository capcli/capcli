import type {
  CellFixtureTurn,
  CellIoOperationShape,
  CellMessages,
  CellMode,
  CellTurnHandlerArgs,
  CellViewSlot,
  EffectLike,
  IoOperations,
  JcsObject,
  JcsValue,
  ResolveAugmentedMap,
  SchemaDef,
  SchemaNode,
  Taint,
  TopicMessages,
  TransitionPair,
  UpcastStepFn,
  Views,
} from "@capcli/contracts";

export type ContractSendMapDef = ResolveAugmentedMap<CellMessages, Readonly<Record<string, JcsValue>>> &
  ResolveAugmentedMap<TopicMessages, Readonly<Record<string, JcsValue>>>;

export type ContractIoMapDef = ResolveAugmentedMap<
  IoOperations,
  Readonly<Record<string, Readonly<Record<string, CellIoOperationShape>>>>
>;

export type ContractViewsMapDef = ResolveAugmentedMap<
  Views,
  Readonly<Record<string, { readonly params: JcsObject; readonly row: JcsObject }>>
>;

export type EmptyViewsDef = Readonly<Record<never, CellViewSlot>>;

export type ViewRowOfDef<TViewName extends string> = TViewName extends keyof ContractViewsMapDef
  ? ContractViewsMapDef[TViewName]["row"]
  : JcsObject;

export type ViewParamsOfDef<TViewName extends string> = TViewName extends keyof ContractViewsMapDef
  ? ContractViewsMapDef[TViewName]["params"]
  : JcsObject;

export interface SchemaNodeCarrierDef {
  readonly node: SchemaNode;
}

export interface MessageUpcastStepDef<TPayload = JcsValue> {
  readonly fromVer: number;
  readonly schema: SchemaNodeCarrierDef;
  readonly upcast: UpcastStepFn;
  readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStepDef<TPayload>;
}

export interface MessageUpcastBuilderDef<TPayload> {
  readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStepDef<TPayload>;
}

export type PrefetchFnDef<TPayload, TState, TParams extends JcsObject = JcsObject> = (payload: TPayload, state: TState | null) => TParams;

export type PrefetchSlotEntryDef<
  TPayload,
  TState,
  TViewId extends keyof ContractViewsMapDef & string = keyof ContractViewsMapDef & string,
> = readonly [TViewId, PrefetchFnDef<TPayload, TState, ViewParamsOfDef<TViewId>>];

export interface CellMessageSpecBaseDef {
  readonly schema: SchemaNodeCarrierDef;
  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntryDef<never, never>>> | undefined;
  readonly requireClean?: boolean | undefined;
  readonly requireRight?: string | undefined;
  readonly transitions?: readonly TransitionPair[] | undefined;
  readonly upcast?: ((u: MessageUpcastBuilderDef<never>) => MessageUpcastStepDef) | undefined;
}

export interface CellMessageSpecDef<TPayload, TState = JcsValue> extends Omit<CellMessageSpecBaseDef, "schema" | "prefetch" | "upcast"> {
  readonly schema: SchemaDef<TPayload>;
  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntryDef<TPayload, TState>>> | undefined;
  readonly upcast?: ((u: MessageUpcastBuilderDef<TPayload>) => MessageUpcastStepDef<TPayload>) | undefined;
}

export type InferMessagePayloadDef<TSpec> = TSpec extends { readonly schema: SchemaDef<infer TPayload> } ? TPayload : JcsValue;

export type InferMessageViewsDef<TSpec, TCellViews extends Readonly<Record<string, CellViewSlot>> = EmptyViewsDef> = TSpec extends {
  readonly prefetch: infer TPrefetch extends Readonly<Record<string, PrefetchSlotEntryDef<never, never>>>;
}
  ? TCellViews & { readonly [K in keyof TPrefetch]: CellViewSlot<ViewRowOfDef<TPrefetch[K][0]>> }
  : TCellViews;

export type CellMessageShapeDef = Omit<CellMessageSpecBaseDef, "upcast">;

export interface CellSubscribeShapeDef {
  readonly schema: SchemaNodeCarrierDef;
  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntryDef<never, never>>> | undefined;
  readonly requireClean?: boolean | undefined;
  readonly transitions?: readonly TransitionPair[] | undefined;
}

export type InferHandlerTaintDef<TSpec> = TSpec extends { readonly requireClean: true } ? "clean" : Taint;

export type PrefetchMapDef<TState = JcsValue> = Readonly<Record<string, PrefetchSlotEntryDef<JcsObject, TState>>>;

export type CellHandlersMapDef<
  TMode extends CellMode,
  TState,
  TMsgs extends Readonly<Record<string, CellMessageShapeDef>>,
  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViewsDef,
  TCellId extends string = string,
> = {
  readonly [K in keyof TMsgs]: (
    args: CellTurnHandlerArgs<
      TMode,
      TState,
      InferMessagePayloadDef<TMsgs[K]>,
      InferMessageViewsDef<TMsgs[K], TViews>,
      keyof TMsgs & string,
      InferHandlerTaintDef<TMsgs[K]>,
      ContractSendMapDef,
      ContractIoMapDef,
      TCellId
    >,
  ) => readonly EffectLike[];
};

export interface CellSubscribeSpecDef<
  TMode extends CellMode,
  TState,
  TPayload,
  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViewsDef,
  TSelfMsg extends string = string,
  TTaint extends Taint = Taint,
  TCellId extends string = string,
> {
  readonly schema: SchemaDef<TPayload>;
  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntryDef<NoInfer<TPayload>, TState>>> | undefined;
  readonly requireClean?: boolean | undefined;
  readonly transitions?: readonly TransitionPair[] | undefined;
  readonly handle: (
    args: CellTurnHandlerArgs<TMode, TState, NoInfer<TPayload>, TViews, TSelfMsg, TTaint, ContractSendMapDef, ContractIoMapDef, TCellId>,
  ) => readonly EffectLike[];
}

export interface FixtureFactoryDef<
  TMode extends CellMode,
  TState,
  TMsgs extends Readonly<Record<string, CellMessageShapeDef>>,
  TSubs extends Readonly<Record<string, CellSubscribeShapeDef>>,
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
          ? InferMessagePayloadDef<TMsgs[TMsg]>
          : TMsg extends keyof TSubs
            ? InferMessagePayloadDef<TSubs[TMsg]>
            : never
    > & { readonly schemaVer?: TSchemaVer | undefined },
  ) => CellFixtureTurn;
}

export interface CellBuildPhaseDef {
  readonly modeSet: boolean;
  readonly hasState: boolean;
  readonly hasMessages: boolean;
  readonly hasHandlers: boolean;
  readonly hasSubscribes: boolean;
  readonly hasFixtures: boolean;
}

export type InitialCellPhaseDef = {
  readonly modeSet: false;
  readonly hasState: false;
  readonly hasMessages: false;
  readonly hasHandlers: false;
  readonly hasSubscribes: false;
  readonly hasFixtures: false;
};

export type SetPhase<TPhase extends CellBuildPhaseDef, TPatch extends Partial<CellBuildPhaseDef>> = {
  readonly modeSet: TPatch["modeSet"] extends boolean ? TPatch["modeSet"] : TPhase["modeSet"];
  readonly hasState: TPatch["hasState"] extends boolean ? TPatch["hasState"] : TPhase["hasState"];
  readonly hasMessages: TPatch["hasMessages"] extends boolean ? TPatch["hasMessages"] : TPhase["hasMessages"];
  readonly hasHandlers: TPatch["hasHandlers"] extends boolean ? TPatch["hasHandlers"] : TPhase["hasHandlers"];
  readonly hasSubscribes: TPatch["hasSubscribes"] extends boolean ? TPatch["hasSubscribes"] : TPhase["hasSubscribes"];
  readonly hasFixtures: TPatch["hasFixtures"] extends boolean ? TPatch["hasFixtures"] : TPhase["hasFixtures"];
};
