import type { SchemaNode } from "./schema.types";
import type {
  Effect,
  JcsObject,
  JcsValue,
  SignalPrecondition,
  Taint,
  TurnInputEnvelope,
  TurnOutputEnvelope,
  ViewFenceSpec,
} from "./wire.types";

export type CellMode = "stateless" | "partitioned" | "singleton";

export type CellConcurrency =
  | { readonly mode: "stateless" }
  | { readonly mode: "singleton" }
  | { readonly mode: "partitioned"; readonly partition_by: string };

export type CellLifecycle = { readonly mode: "permanent" } | { readonly mode: "ephemeral"; readonly ttl_ms: number };

export type OnMaxAttempts = "pause" | "dlq";

export type CellStatus = "active" | "paused" | "quarantined" | "retired" | "deleted";

export type TransitionPair = readonly [string, string];

export interface CellLimits {
  readonly turn_budget_ceiling?: number | undefined;
  readonly wire_bytes_ceiling?: number | undefined;
  readonly on_max_attempts?: OnMaxAttempts | undefined;
}

export interface PrefetchBindingSpec {
  readonly view_id: string;
  readonly bind_expr?: string | undefined;
}

export interface CellMessageManifest {
  readonly schema: SchemaNode;
  readonly prefetch?: Readonly<Record<string, PrefetchBindingSpec>> | undefined;
  readonly require_clean: boolean;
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
  readonly doc?: string | undefined;
  readonly supersedes?: string | undefined;
  readonly schema_ver: number;
  readonly concurrency: CellConcurrency;
  readonly lifecycle: CellLifecycle;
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

export interface CellViewSlot<TRow extends JcsObject = JcsObject> {
  readonly items: readonly TRow[];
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

export interface CellTimeoutSpec {
  readonly timeoutSlot: string;
  readonly timeoutMs: number;
  readonly onTimeout: string;
  readonly timeoutPayload?: JcsValue | undefined;
}

export interface CellNoTimeoutSpec {
  readonly timeoutSlot?: undefined;
  readonly timeoutMs?: undefined;
  readonly onTimeout?: undefined;
  readonly timeoutPayload?: undefined;
}

export type CellAwaitIoOptions = { readonly replyTo: string } & (CellTimeoutSpec | CellNoTimeoutSpec);

export type CellAwaitSendOptions = CellSendOptions & { readonly replyTo: string } & (CellTimeoutSpec | CellNoTimeoutSpec);

export interface CellIoOperationShape {
  readonly req: JcsValue;
  readonly res: JcsValue;
}

export interface CellContext<
  TMode extends CellMode = "partitioned",
  TState = JcsValue,
  TSelfMsg extends string = string,
  TTaint extends Taint = Taint,
  TSendMap extends Readonly<Record<string, JcsValue>> = Readonly<Record<string, JcsValue>>,
  TIoMap extends Readonly<Record<string, Readonly<Record<string, CellIoOperationShape>>>> = Readonly<
    Record<string, Readonly<Record<string, CellIoOperationShape>>>
  >,
> {
  readonly ts: number;
  readonly scopeKey: string;
  readonly taint: TTaint;
  readonly corrId: string;
  readonly epoch: number;
  readonly partitionKey: string;
  readonly uuid: () => string;
  readonly log: (message: string) => void;
  readonly self: <TMsg extends TSelfMsg>(msg: TMsg) => `${string}.${TMsg}`;
  readonly mutate: TMode extends "stateless" ? never : (nextState: TState) => Effect;
  readonly delete: TMode extends "stateless" ? never : () => Effect;
  readonly send: <TTarget extends keyof TSendMap & string>(target: TTarget, payload: TSendMap[TTarget], opts?: CellSendOptions) => Effect;
  readonly cancel: (cancelKey: string) => Effect;
  readonly cancelSelfCorr: (corrId?: string) => Effect;
  readonly io: <TResource extends keyof TIoMap & string, TOp extends keyof TIoMap[TResource] & string>(
    resourceId: TResource,
    op: TOp,
    request: TIoMap[TResource][TOp]["req"],
    replyTo: string,
  ) => Effect;
  readonly fail: (reason: string) => Effect;
  readonly awaitIo: <TResource extends keyof TIoMap & string, TOp extends keyof TIoMap[TResource] & string>(
    resourceId: TResource,
    op: TOp,
    request: TIoMap[TResource][TOp]["req"],
    opts: CellAwaitIoOptions,
  ) => readonly Effect[];
  readonly awaitSend: <TTarget extends keyof TSendMap & string>(
    target: TTarget,
    payload: TSendMap[TTarget],
    opts: CellAwaitSendOptions,
  ) => readonly Effect[];
  readonly awaitTimeout: (slot: string, delayMs: number, onTimeout: string, payload: JcsValue) => readonly Effect[];
}

export interface ExpectedEffectSpec {
  readonly kind: Effect["kind"];
  readonly target?: string | undefined;
}

export interface CellFixtureTurn {
  readonly name: string;
  readonly golden: boolean;
  readonly schemaVer?: number | undefined;
  readonly state: JcsValue | null;
  readonly message: string;
  readonly payload: JcsValue;
  readonly prefetched?: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined;
  readonly taint?: Taint | undefined;
  readonly ts?: number | undefined;
  readonly expectEffects?: readonly ExpectedEffectSpec[] | undefined;
}

export type UpcastStepFn = (value: JcsValue) => JcsValue;

export interface CellTurnHandlerArgs<
  TMode extends CellMode = CellMode,
  TState = JcsValue,
  TPayload = JcsValue,
  TViews extends Readonly<Record<string, CellViewSlot>> = Readonly<Record<string, never>>,
  TSelfMsg extends string = string,
  TTaint extends Taint = Taint,
  TSendMap extends Readonly<Record<string, JcsValue>> = Readonly<Record<string, JcsValue>>,
  TIoMap extends Readonly<Record<string, Readonly<Record<string, CellIoOperationShape>>>> = Readonly<
    Record<string, Readonly<Record<string, CellIoOperationShape>>>
  >,
> {
  readonly state: TMode extends "stateless" ? null : TState | null;
  readonly payload: TPayload;
  readonly views: TViews;
  readonly ctx: CellContext<TMode, TState, TSelfMsg, TTaint, TSendMap, TIoMap>;
}

export interface BuiltCellModule {
  readonly manifest: CellManifest;
  readonly handle: (input: TurnInputEnvelope) => TurnOutputEnvelope;
  readonly fixtures: readonly CellFixtureTurn[];
  readonly upcastState?: ((fromVer: number, state: JcsValue) => JcsValue) | undefined;
  readonly upcastSignal?: ((message: string, fromVer: number, payload: JcsValue) => JcsValue) | undefined;
}
