import type {
  DiagnosticCode,
  EndpointRef,
  HttpAuthType,
  HttpMethod,
  IoDeliveryMode,
  JcsValue,
  PatchPhase,
  ResourceSpec,
  ScenarioHarness,
  ScenarioIoFault,
  ScenarioIoSequenceStep,
  ScenarioQueryResult,
  ScenarioSpec,
  SchemaDef,
  VaultRef,
  WebhookScheme,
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

export interface HttpTransportInput {
  readonly baseUrlRef: EndpointRef;
  readonly auth: { readonly type: HttpAuthType; readonly vaultRef: VaultRef };
  readonly rateLimit: { readonly callsPerMin: number; readonly callsPerMonth: number };
}

export interface OpenApiLockInput {
  readonly specSha256: string;
  readonly ops: readonly string[];
}

export interface ResourceOpInput<TReq = JcsValue, TRes = JcsValue> {
  readonly method: HttpMethod;
  readonly path: string;
  readonly delivery: IoDeliveryMode;
  readonly idempotencyHeader?: string | undefined;
  readonly req: SchemaDef<TReq>;
  readonly res: SchemaDef<TRes>;
  readonly simMock?: NoInfer<TRes> | undefined;
}

export type WebhookInput = {
  readonly signatureHeader: string;
  readonly scheme: WebhookScheme;
  readonly vaultRef: VaultRef | readonly VaultRef[];
  readonly toleranceSeconds: number;
  readonly target: string;
  readonly partitionKeyFrom?: string | undefined;
  readonly payloadMap?: Readonly<Record<string, string>> | undefined;
} & (
  | { readonly scopeKey: string; readonly scopeKeyFrom?: never | undefined }
  | { readonly scopeKey?: never | undefined; readonly scopeKeyFrom: string }
);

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

export interface ResourceBuilder<TPhase extends ResourceBuildPhase = InitialResourcePhase> {
  readonly http: TPhase["hasHttp"] extends false
    ? (spec: HttpTransportInput) => ResourceBuilder<Omit<TPhase, "hasHttp"> & PatchPhase<ResourceBuildPhase, { readonly hasHttp: true }>>
    : never;
  readonly openapiLock: TPhase["hasLock"] extends false
    ? (spec: OpenApiLockInput) => ResourceBuilder<Omit<TPhase, "hasLock"> & PatchPhase<ResourceBuildPhase, { readonly hasLock: true }>>
    : never;
  readonly operations: TPhase["hasOps"] extends false
    ? <
        const TOps extends {
          readonly [K in keyof TOps]: ResourceOpInput<NoInfer<InferOpReq<TOps[K]>>, NoInfer<InferOpRes<TOps[K]>>>;
        },
      >(
        ops: TOps,
      ) => ResourceBuilder<Omit<TPhase, "hasOps"> & PatchPhase<ResourceBuildPhase, { readonly hasOps: true }>>
    : never;
  readonly webhook: TPhase["hasWebhook"] extends false
    ? (spec: WebhookInput) => ResourceBuilder<Omit<TPhase, "hasWebhook"> & PatchPhase<ResourceBuildPhase, { readonly hasWebhook: true }>>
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

type ScenarioEmitFn = <const TTarget extends ScenarioEmitTarget>(target: TTarget, payload: ScenarioEmitPayload<TTarget>) => void;

export type TypedScenarioHarness = Pick<ScenarioHarness, "nowMs" | "advanceClockMs" | "assertDenied" | "assert"> & {
  readonly emit: ScenarioEmitFn;
  readonly emitUntrusted: ScenarioEmitFn;
  readonly drain: (opts?: { readonly holdIo?: readonly ScenarioIoPair[] | undefined }) => Promise<void>;
  readonly mockIo: ContractIoFn<"res">;
  readonly mockIoSequence: ContractIoFn<"steps">;
  readonly mockIoFault: ContractIoFn<"fault">;
  readonly reconcileIo: ContractIoFn<"ok"> & ContractIoFn<"fail">;
  readonly injectWebhook: (resourceId: keyof ContractIoMap & string, body: JcsValue) => void;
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
