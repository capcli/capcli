import type {
  DiagnosticCode,
  HttpTransportSpec,
  JcsValue,
  OpenApiLockSpec,
  PatchPhase,
  ResourceOpSpec,
  ResourceSpec,
  ScenarioDrainOptions,
  ScenarioHarness,
  ScenarioIoFault,
  ScenarioIoSequenceStep,
  ScenarioQueryResult,
  ScenarioSpec,
  SchemaDef,
  WebhookSpec,
} from "@capcli/protocol";
import type {
  ContractCellStates,
  ContractExternalViewsMap,
  ContractIoMap,
  ContractIoRes,
  ContractSendMap,
  ContractViewsMap,
} from "./builder.phase.types.js";

export type InferOpReq<TOp> = TOp extends { readonly req: SchemaDef<infer TReq> } ? TReq : JcsValue;

export type InferOpRes<TOp> = TOp extends { readonly res: SchemaDef<infer TRes> } ? TRes : JcsValue;

export interface ResourceOpInput<TReq = JcsValue, TRes = JcsValue> extends Omit<ResourceOpSpec, "req" | "res" | "sim_mock"> {
  readonly req: SchemaDef<TReq>;
  readonly res: SchemaDef<TRes>;
  readonly sim_mock?: NoInfer<TRes> | undefined;
}

export interface ResourceBuildPhase {
  readonly has_http: boolean;
  readonly has_lock: boolean;
  readonly has_ops: boolean;
  readonly has_webhook: boolean;
}

export type InitialResourcePhase = {
  readonly has_http: false;
  readonly has_lock: false;
  readonly has_ops: false;
  readonly has_webhook: false;
};

export interface ResourceBuilder<TPhase extends ResourceBuildPhase = InitialResourcePhase> {
  readonly http: TPhase["has_http"] extends false
    ? (spec: HttpTransportSpec) => ResourceBuilder<Omit<TPhase, "has_http"> & PatchPhase<ResourceBuildPhase, { readonly has_http: true }>>
    : never;
  readonly openapi_lock: TPhase["has_lock"] extends false
    ? (spec: OpenApiLockSpec) => ResourceBuilder<Omit<TPhase, "has_lock"> & PatchPhase<ResourceBuildPhase, { readonly has_lock: true }>>
    : never;
  readonly operations: TPhase["has_ops"] extends false
    ? <
        const TOps extends {
          readonly [K in keyof TOps]: ResourceOpInput<NoInfer<InferOpReq<TOps[K]>>, NoInfer<InferOpRes<TOps[K]>>>;
        },
      >(
        ops: TOps,
      ) => ResourceBuilder<Omit<TPhase, "has_ops"> & PatchPhase<ResourceBuildPhase, { readonly has_ops: true }>>
    : never;
  readonly webhook: TPhase["has_webhook"] extends false
    ? (spec: WebhookSpec) => ResourceBuilder<Omit<TPhase, "has_webhook"> & PatchPhase<ResourceBuildPhase, { readonly has_webhook: true }>>
    : never;
  readonly build: TPhase["has_http"] extends true ? (TPhase["has_ops"] extends true ? () => ResourceSpec : never) : never;
}

export type ScenarioEmitTarget = {
  readonly [K in keyof ContractSendMap & string]: K | (K extends `${infer TCell}.${infer TMsg}` ? `${TCell}:${string}.${TMsg}` : never);
}[keyof ContractSendMap & string];

export type ScenarioEmitPayload<TTarget extends string> = TTarget extends keyof ContractSendMap
  ? ContractSendMap[TTarget]
  : TTarget extends `${infer TCell}:${string}.${infer TMsg}`
    ? `${TCell}.${TMsg}` extends keyof ContractSendMap
      ? ContractSendMap[`${TCell}.${TMsg}`]
      : never
    : never;

export type ScenarioIoPair = {
  readonly [R in keyof ContractIoMap & string]: {
    readonly [O in keyof ContractIoMap[R] & string]: readonly [R, O];
  }[keyof ContractIoMap[R] & string];
}[keyof ContractIoMap & string];

type QueryableViewsMap = ContractViewsMap & ContractExternalViewsMap;

export interface TypedScenarioScopeView {
  readonly query: <V extends keyof QueryableViewsMap & string>(
    viewId: V,
    params: QueryableViewsMap[V]["params"] & { readonly limit?: number | undefined; readonly cursor?: string | undefined },
  ) => ScenarioQueryResult<QueryableViewsMap[V]["row"]>;
}

type IoPayload<R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string, TKind> = TKind extends "steps"
  ? readonly ScenarioIoSequenceStep<ContractIoRes<R, O>>[]
  : TKind extends "fail"
    ? DiagnosticCode
    : TKind extends "fault"
      ? ScenarioIoFault
      : ContractIoRes<R, O>;

type IoCallArgs<R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string, TKind> = TKind extends "ok" | "fail"
  ? readonly [resolution: TKind, payload?: IoPayload<R, O, TKind>]
  : readonly [payload: IoPayload<R, O, TKind>];

type ContractIoFn<TKind> = <R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string>(
  resourceId: R,
  op: O,
  ...args: IoCallArgs<R, O, TKind>
) => void;

type ScenarioEmitFn = <const TTarget extends ScenarioEmitTarget>(target: TTarget, payload: ScenarioEmitPayload<TTarget>) => Promise<void>;

export type TypedScenarioHarness = Pick<ScenarioHarness, "nowMs" | "advanceClockMs" | "assertDenied" | "assert"> & {
  readonly emit: ScenarioEmitFn;
  readonly emitUntrusted: ScenarioEmitFn;
  readonly drain: (opts?: ScenarioDrainOptions) => Promise<void>;
  readonly mockIo: ContractIoFn<"res">;
  readonly mockIoSequence: ContractIoFn<"steps">;
  readonly mockIoFault: ContractIoFn<"fault">;
  readonly reconcileIo: ContractIoFn<"ok"> & ContractIoFn<"fail">;
  readonly injectWebhook: (resourceId: keyof ContractIoMap & string, body: JcsValue) => Promise<void>;
  readonly assertCell: <C extends keyof ContractCellStates & string>(
    cellId: C,
    partitionKey: string,
    pred: (state: ContractCellStates[C] | null) => boolean,
  ) => void;
  readonly query: TypedScenarioScopeView["query"];
  readonly asScope: (scopeKey: string, fn: (scope: TypedScenarioScopeView) => void) => void;
};

export interface ScenarioScopedBuilder {
  readonly run: (fn: (t: TypedScenarioHarness) => Promise<void> | void) => ScenarioSpec<TypedScenarioHarness>;
}

export interface ScenarioBuilder {
  readonly scope: (scopeKey: string) => ScenarioScopedBuilder;
}
