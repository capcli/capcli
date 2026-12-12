import type {
  HttpMethod,
  HttpTransportSpec,
  IoDeliveryMode,
  JcsValue,
  OpenApiLockSpec,
  ResourceSpec,
  ScenarioHarness,
  ScenarioSpec,
  WebhookSpec,
} from "@capcli/protocol";
import type { SchemaNodeCarrier } from "./builder.types";

export interface ResourceOpInput {
  readonly method: HttpMethod;
  readonly path: string;
  readonly delivery: IoDeliveryMode;
  readonly idempotencyHeader?: string | undefined;
  readonly req: SchemaNodeCarrier;
  readonly res: SchemaNodeCarrier;
  readonly simMock?: JcsValue | undefined;
}

export interface ResourceBuilder {
  readonly http: (spec: HttpTransportSpec) => ResourceBuilder;
  readonly openapiLock: (spec: OpenApiLockSpec) => ResourceBuilder;
  readonly operations: (ops: Readonly<Record<string, ResourceOpInput>>) => ResourceBuilder;
  readonly webhook: (spec: WebhookSpec) => ResourceBuilder;
  readonly build: () => ResourceSpec;
}

export interface ScenarioBuilder {
  readonly scope: (scopeKey: string) => ScenarioBuilder;
  readonly run: (fn: (t: ScenarioHarness) => void) => ScenarioSpec;
}
