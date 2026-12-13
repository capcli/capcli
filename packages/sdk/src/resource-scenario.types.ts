import type {
  HttpMethod,
  HttpTransportSpec,
  IoDeliveryMode,
  JcsValue,
  OpenApiLockSpec,
  ResourceSpec,
  ScenarioHarness,
  ScenarioSpec,
  SchemaDef,
  WebhookSpec,
} from "@capcli/contracts";
import type { SchemaNodeCarrier } from "./builder.types";

export type InferOpReq<TOp> = TOp extends { readonly req: SchemaDef<infer TReq> } ? TReq : JcsValue;

export type InferOpRes<TOp> = TOp extends { readonly res: SchemaDef<infer TRes> } ? TRes : JcsValue;

export interface ResourceOpInput<TReq = JcsValue, TRes = JcsValue> {
  readonly method: HttpMethod;
  readonly path: string;
  readonly delivery: IoDeliveryMode;
  readonly idempotencyHeader?: string | undefined;
  readonly req: SchemaDef<TReq>;
  readonly res: SchemaDef<TRes>;
  readonly simMock?: NoInfer<TRes> | undefined;
}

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

export interface ScenarioScopedBuilder {
  readonly run: (fn: (t: ScenarioHarness) => void) => ScenarioSpec;
}

export interface ScenarioBuilder {
  readonly scope: (scopeKey: string) => ScenarioScopedBuilder;
}
