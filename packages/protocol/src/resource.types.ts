import type { SchemaNode } from "./schema.types.js";
import type { JcsValue } from "./wire.types.js";

export type EndpointRef = `endpoint://${string}`;

export type VaultRef = `vault://${string}`;

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type HttpAuthType = "bearer" | "basic" | "hmac";

export type IoDeliveryMode = "idempotent" | "at_most_once";

export type WebhookScheme = "hmac_sha256" | "stripe_v1" | "rfc_standard" | "ed25519";

export interface HttpAuthSpec {
  readonly type: HttpAuthType;
  readonly vaultRef: VaultRef;
}

export interface RateLimitSpec {
  readonly callsPerMin: number;
  readonly callsPerMonth: number;
}

export interface HttpTransportSpec {
  readonly baseUrlRef: EndpointRef;
  readonly auth: HttpAuthSpec;
  readonly rateLimit: RateLimitSpec;
}

export interface OpenApiLockSpec {
  readonly specSha256: string;
  readonly ops: readonly string[];
}

export interface ResourceOpSpec {
  readonly method: HttpMethod;
  readonly path: string;
  readonly delivery: IoDeliveryMode;
  readonly idempotencyHeader?: string | undefined;
  readonly req: SchemaNode;
  readonly res: SchemaNode;
  readonly simMock?: JcsValue | undefined;
}

export type WebhookScopeSelector =
  | { readonly scopeKey: string; readonly scopeKeyFrom?: never | undefined }
  | { readonly scopeKey?: never | undefined; readonly scopeKeyFrom: string };

export interface WebhookSpecBase {
  readonly signatureHeader: string;
  readonly scheme: WebhookScheme;
  readonly vaultRef: VaultRef | readonly VaultRef[];
  readonly toleranceSeconds: number;
  readonly target: string;
  readonly partitionKeyFrom?: string | undefined;
  readonly payloadMap?: Readonly<Record<string, string>> | undefined;
}

export type WebhookSpec = WebhookSpecBase & WebhookScopeSelector;

export interface ResourceSpec {
  readonly id: string;
  readonly http: HttpTransportSpec;
  readonly openapi_lock?: OpenApiLockSpec | undefined;
  readonly operations: Readonly<Record<string, ResourceOpSpec>>;
  readonly webhook?: WebhookSpec | undefined;
  readonly vault_refs: readonly VaultRef[];
}

export type IoReply<TData = JcsValue> =
  | {
      readonly ok: true;
      readonly data?: TData | undefined;
      readonly error_code?: undefined;
      readonly http_status?: number | undefined;
      readonly io_id?: string | undefined;
    }
  | {
      readonly ok: false;
      readonly data?: undefined;
      readonly error_code?: string | undefined;
      readonly http_status?: number | undefined;
      readonly io_id?: string | undefined;
    };
