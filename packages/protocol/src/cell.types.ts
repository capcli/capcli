import type { SchemaNode } from "./schema.types.js";
import type {
  Effect,
  JcsObject,
  JcsValue,
  SignalPrecondition,
  Taint,
  TurnInputEnvelope,
  TurnOutputEnvelope,
  ViewFenceSpec,
} from "./wire.types.js";

export type CellMode = "stateless" | "partitioned" | "singleton";

export type CellConcurrency =
  | { readonly mode: "stateless" }
  | { readonly mode: "singleton" }
  | { readonly mode: "partitioned"; readonly partition_by: string };

export type CellStatus = "active" | "paused" | "quarantined" | "retired" | "deleted";

export type TransitionPair = readonly [string, string];

export interface CellLimits {
  readonly turn_budget_ceiling?: number | undefined;
}

export type PrefetchParamBinding =
  | { readonly source: "payload" | "state"; readonly path: string; readonly fallback?: string | number | boolean | null | undefined }
  | { readonly source: "const"; readonly value: string | number | boolean | null };

export interface PrefetchBindingSpec {
  readonly view_id: string;
  readonly params?: Readonly<Record<string, PrefetchParamBinding>> | undefined;
}

export type CellRight = `emit:${string}` | `io:${string}` | `view:${string}`;

export interface CellMessageManifest {
  readonly schema: SchemaNode;
  readonly prefetch?: Readonly<Record<string, PrefetchBindingSpec>> | undefined;
  readonly require_clean: boolean;
  readonly require_right?: string | undefined;
  readonly transitions?: readonly TransitionPair[] | undefined;
}

export interface MessageSpecCore {
  readonly schema: SchemaNode;
  readonly prefetch?: Readonly<Record<string, PrefetchBindingSpec>> | undefined;
  readonly require_clean?: boolean | undefined;
  readonly require_right?: string | undefined;
  readonly transitions?: readonly TransitionPair[] | undefined;
}

export interface CellSubscribeManifest {
  readonly schema: SchemaNode;
  readonly require_clean: boolean;
  readonly transitions?: readonly TransitionPair[] | undefined;
}

export interface CellManifest {
  readonly id: string;
  readonly doc: string;
  readonly summary?: string | undefined;
  readonly supersedes?: string | undefined;
  readonly schema_ver: number;
  readonly concurrency: CellConcurrency;
  readonly retired: boolean;
  readonly indexes: readonly (string | readonly string[])[];
  readonly prefetch?: Readonly<Record<string, PrefetchBindingSpec>> | undefined;
  readonly state_schema: SchemaNode | null;
  readonly required_rights: readonly string[];
  readonly limits: CellLimits;
  readonly messages: Readonly<Record<string, CellMessageManifest>>;
  readonly subscribes: Readonly<Record<string, CellSubscribeManifest>>;
}

export type EffectLike = Effect | readonly Effect[] | false | null | undefined;

export interface CellViewSlot<TRow extends object = JcsObject> {
  readonly items: readonly TRow[];
  readonly one: () => TRow | undefined;
  readonly fence: () => ViewFenceSpec;
}

export interface CellSendOptions {
  readonly deliverAt?: number | undefined;
  readonly replyTo?: string | undefined;
  readonly cancelKey?: string | undefined;
  readonly dedupKey?: string | undefined;
  readonly precondition?: SignalPrecondition | undefined;
  readonly partitionKey?: string | undefined;
}

export interface CellTimeoutSpec<TSelfTarget extends string = string, TTimeoutPayload = JcsValue | object> {
  readonly timeoutSlot: string;
  readonly timeoutMs: number;
  readonly onTimeout: TSelfTarget;
  readonly timeoutPayload: TTimeoutPayload;
}

export interface CellNoTimeoutSpec {
  readonly timeoutSlot?: undefined;
  readonly timeoutMs?: undefined;
  readonly onTimeout?: undefined;
  readonly timeoutPayload?: undefined;
}

export type CellAwaitIoOptions<
  TReplyTarget extends string = string,
  TTimeoutTarget extends string = TReplyTarget,
  TTimeoutPayload = JcsValue | object,
> = {
  readonly replyTo: TReplyTarget;
} & (CellTimeoutSpec<TTimeoutTarget, TTimeoutPayload> | CellNoTimeoutSpec);

export type CellAwaitSendOptions<
  TReplyTarget extends string = string,
  TTimeoutTarget extends string = TReplyTarget,
  TTimeoutPayload = JcsValue | object,
> = Omit<CellSendOptions, "replyTo"> & {
  readonly replyTo: TReplyTarget;
} & (CellTimeoutSpec<TTimeoutTarget, TTimeoutPayload> | CellNoTimeoutSpec);

export interface CellIoOperationShape {
  readonly req: JcsValue | object;
  readonly res: JcsValue | object;
}

type CellSendMapDefault = Readonly<Record<string, JcsValue | object>>;
type CellIoMapDefault = Readonly<Record<string, Readonly<Record<string, CellIoOperationShape>>>>;

export interface CellContext<
  TMode extends CellMode = "partitioned",
  TState = JcsValue,
  TSelfMsg extends string = string,
  TTaint extends Taint = Taint,
  TSendMap extends CellSendMapDefault = CellSendMapDefault,
  TIoMap extends CellIoMapDefault = CellIoMapDefault,
  TCellId extends string = string,
> {
  readonly ts: number;
  readonly scopeKey: string;
  readonly taint: TTaint;
  readonly corrId: string;
  readonly epoch: number;
  readonly partitionKey: string;
  readonly uuid: () => string;
  readonly log: (message: string) => void;
  readonly self: <TMsg extends TSelfMsg>(msg: TMsg) => `${TCellId}.${TMsg}`;
  readonly mutate: TMode extends "stateless" ? never : (nextState: TState) => Effect;
  readonly delete: TMode extends "stateless" ? never : () => Effect;
  readonly send: <TTarget extends keyof TSendMap & string>(target: TTarget, payload: TSendMap[TTarget], opts?: CellSendOptions) => Effect;
  readonly cancel: (cancelKey: string) => Effect;
  readonly cancelSelfCorr: (corrId?: string) => Effect;
  readonly io: <TResource extends keyof TIoMap & string, TOp extends keyof TIoMap[TResource] & string>(
    resourceId: TResource,
    op: TOp,
    request: TIoMap[TResource][TOp]["req"],
    replyTo: `${TCellId}.${TSelfMsg}`,
  ) => Effect;
  readonly fail: (reason: string) => Effect;
  readonly awaitIo: <
    TResource extends keyof TIoMap & string,
    TOp extends keyof TIoMap[TResource] & string,
    TTimeoutMsg extends TSelfMsg = TSelfMsg,
  >(
    resourceId: TResource,
    op: TOp,
    request: TIoMap[TResource][TOp]["req"],
    opts: CellAwaitIoOptions<`${TCellId}.${TSelfMsg}`, `${TCellId}.${TTimeoutMsg}`, TSendMap[`${TCellId}.${TTimeoutMsg}`]>,
  ) => readonly Effect[];
  readonly awaitSend: <TTarget extends keyof TSendMap & string, TTimeoutMsg extends TSelfMsg = TSelfMsg>(
    target: TTarget,
    payload: TSendMap[TTarget],
    opts: CellAwaitSendOptions<`${TCellId}.${TSelfMsg}`, `${TCellId}.${TTimeoutMsg}`, TSendMap[`${TCellId}.${TTimeoutMsg}`]>,
  ) => readonly Effect[];
  readonly awaitTimeout: <TTimeoutMsg extends TSelfMsg>(
    slot: string,
    delayMs: number,
    onTimeout: `${TCellId}.${TTimeoutMsg}`,
    payload: TSendMap[`${TCellId}.${TTimeoutMsg}`],
  ) => readonly Effect[];
}

export interface ExpectedEffectSpec {
  readonly kind: Effect["kind"];
  readonly target?: string | undefined;
}

export interface CellFixtureTurn<
  TState = JcsValue,
  TMessage extends string = string,
  TPayload = JcsValue,
  TPrefetch extends Readonly<Record<string, { readonly items: readonly object[] }>> = Readonly<
    Record<string, { readonly items: readonly JcsObject[] }>
  >,
> {
  readonly name: string;
  readonly golden: boolean;
  readonly schemaVer?: number | undefined;
  readonly state: TState | null;
  readonly message: TMessage;
  readonly payload: TPayload;
  readonly prefetched?: TPrefetch | undefined;
  readonly taint?: Taint | undefined;
  readonly ts?: number | undefined;
  readonly expectEffects: readonly ExpectedEffectSpec[];
}

export type UpcastStepFn = (value: JcsValue) => JcsValue;

export interface CellTurnHandlerArgs<
  TMode extends CellMode = CellMode,
  TState = JcsValue,
  TPayload = JcsValue,
  TViews extends Readonly<Record<string, CellViewSlot>> = Readonly<Record<string, never>>,
  TSelfMsg extends string = string,
  TTaint extends Taint = Taint,
  TSendMap extends CellSendMapDefault = CellSendMapDefault,
  TIoMap extends CellIoMapDefault = CellIoMapDefault,
  TCellId extends string = string,
> {
  readonly state: TMode extends "stateless" ? null : TState | null;
  readonly payload: TPayload;
  readonly views: TViews;
  readonly ctx: CellContext<TMode, TState, TSelfMsg, TTaint, TSendMap, TIoMap, TCellId>;
}

export interface BuiltCellModule {
  readonly manifest: CellManifest;
  readonly handle: (input: TurnInputEnvelope) => TurnOutputEnvelope;
  readonly fixtures: readonly CellFixtureTurn[];
  readonly upcastState?: ((fromVer: number, state: JcsValue) => JcsValue) | undefined;
  readonly upcastSignal?: ((message: string, fromVer: number, payload: JcsValue) => JcsValue) | undefined;
}
