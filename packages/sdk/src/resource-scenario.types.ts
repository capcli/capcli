import type {
  DiagnosticCode,
  HttpTransportSpec,
  JcsValue,
  OpenApiLockSpec,
  ResourceOpSpec,
  ResourceSpec,
  ScenarioHarness,
  ScenarioIoFault,
  ScenarioIoSequenceStep,
  ScenarioQueryResult,
  ScenarioSpec,
  SchemaDef,
  WebhookSpec,
} from "@capcli/protocol";
import type { ContractCellStates, ContractIoMap, ContractIoRes, ContractSendMap, ContractViewsMap } from "./builder.phase.types.js";

export type InferOpReq<TOp> = TOp extends { readonly req: SchemaDef<infer TReq> } ? TReq : JcsValue;

export type InferOpRes<TOp> = TOp extends { readonly res: SchemaDef<infer TRes> } ? TRes : JcsValue;

export type ResourceOpInput<TReq = JcsValue, TRes = JcsValue> = Omit<ResourceOpSpec, "req" | "res" | "sim_mock"> & {
  readonly req: SchemaDef<TReq>;
  readonly res: SchemaDef<TRes>;
  readonly sim_mock?: NoInfer<TRes> | undefined;
};

export interface ResourceBuildPhase {
  readonly hasHttp: boolean;
  readonly hasLock: boolean;
  readonly hasOps: boolean;
  readonly hasWebhook: boolean;
}

export type InitialResourcePhase = {
  readonly hasHttp: false;
  readonly hasLock: false;
  readonly hasOps: false;
  readonly hasWebhook: false;
};

type SetResourcePhase<TPhase extends ResourceBuildPhase, TPatch extends Partial<ResourceBuildPhase>> = {
  readonly hasHttp: TPatch["hasHttp"] extends boolean ? TPatch["hasHttp"] : TPhase["hasHttp"];
  readonly hasLock: TPatch["hasLock"] extends boolean ? TPatch["hasLock"] : TPhase["hasLock"];
  readonly hasOps: TPatch["hasOps"] extends boolean ? TPatch["hasOps"] : TPhase["hasOps"];
  readonly hasWebhook: TPatch["hasWebhook"] extends boolean ? TPatch["hasWebhook"] : TPhase["hasWebhook"];
};

export interface ResourceBuilder<TPhase extends ResourceBuildPhase = InitialResourcePhase> {
  readonly http: TPhase["hasHttp"] extends false
    ? (spec: HttpTransportSpec) => ResourceBuilder<SetResourcePhase<TPhase, { readonly hasHttp: true }>>
    : never;
  readonly openapiLock: TPhase["hasLock"] extends false
    ? (spec: OpenApiLockSpec) => ResourceBuilder<SetResourcePhase<TPhase, { readonly hasLock: true }>>
    : never;
  readonly operations: TPhase["hasOps"] extends false
    ? <
        const TOps extends {
          readonly [K in keyof TOps]: ResourceOpInput<NoInfer<InferOpReq<TOps[K]>>, NoInfer<InferOpRes<TOps[K]>>>;
        },
      >(
        ops: TOps,
      ) => ResourceBuilder<SetResourcePhase<TPhase, { readonly hasOps: true }>>
    : never;
  readonly webhook: TPhase["hasWebhook"] extends false
    ? (spec: WebhookSpec) => ResourceBuilder<SetResourcePhase<TPhase, { readonly hasWebhook: true }>>
    : never;
  readonly build: TPhase["hasHttp"] extends true ? (TPhase["hasOps"] extends true ? () => ResourceSpec : never) : never;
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

export interface TypedScenarioScopeView {
  readonly query: <V extends keyof ContractViewsMap & string>(
    viewId: V,
    params: ContractViewsMap[V]["params"] & { readonly limit?: number | undefined; readonly cursor?: string | undefined },
  ) => ScenarioQueryResult<ContractViewsMap[V]["row"]>;
}

export type TypedScenarioHarness = Omit<
  ScenarioHarness,
  | "nowMs"
  | "emit"
  | "emitUntrusted"
  | "drain"
  | "advanceClockMs"
  | "mockIo"
  | "mockIoSequence"
  | "mockIoFault"
  | "reconcileIo"
  | "injectWebhook"
  | "assertCell"
  | "assertDenied"
  | "assert"
  | "query"
  | "asScope"
> & {
  readonly nowMs: () => number;
  readonly emit: <const TTarget extends ScenarioEmitTarget>(target: TTarget, payload: ScenarioEmitPayload<TTarget>) => void;
  readonly emitUntrusted: <const TTarget extends ScenarioEmitTarget>(target: TTarget, payload: ScenarioEmitPayload<TTarget>) => void;
  readonly drain: (opts?: { readonly holdIo?: readonly ScenarioIoPair[] | undefined }) => Promise<void>;
  readonly advanceClockMs: (ms: number) => void;
  readonly mockIo: <R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string>(
    resourceId: R,
    op: O,
    body: ContractIoRes<R, O>,
  ) => void;
  readonly mockIoSequence: <R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string>(
    resourceId: R,
    op: O,
    steps: readonly ScenarioIoSequenceStep<ContractIoRes<R, O>>[],
  ) => void;
  readonly mockIoFault: <R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string>(
    resourceId: R,
    op: O,
    fault: ScenarioIoFault,
  ) => void;
  readonly reconcileIo: {
    <R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string>(
      resourceId: R,
      op: O,
      resolution: "ok",
      payload?: ContractIoRes<R, O>,
    ): void;
    <R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string>(
      resourceId: R,
      op: O,
      resolution: "fail",
      errorCode?: DiagnosticCode,
    ): void;
  };
  readonly injectWebhook: (resourceId: keyof ContractIoMap & string, body: JcsValue) => void;
  readonly assertCell: <C extends keyof ContractCellStates & string>(
    cellId: C,
    partitionKey: string,
    pred: (state: ContractCellStates[C] | null) => boolean,
  ) => void;
  readonly assertDenied: (fn: () => void, expectedCode: DiagnosticCode) => void;
  readonly assert: (cond: boolean, message: string) => void;
  readonly query: TypedScenarioScopeView["query"];
  readonly asScope: (scopeKey: string, fn: (scope: TypedScenarioScopeView) => void) => void;
};

export interface ScenarioScopedBuilder {
  readonly run: (fn: (t: TypedScenarioHarness) => Promise<void> | void) => ScenarioSpec<TypedScenarioHarness>;
}

export interface ScenarioBuilder {
  readonly scope: (scopeKey: string) => ScenarioScopedBuilder;
}
