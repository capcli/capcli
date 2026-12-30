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
  readonly vault_ref: VaultRef;
}

export interface RateLimitSpec {
  readonly calls_per_min: number;
  readonly calls_per_month: number;
}

export interface HttpTransportSpec {
  readonly base_url_ref: EndpointRef;
  readonly auth: HttpAuthSpec;
  readonly rate_limit: RateLimitSpec;
}

export interface OpenApiLockSpec {
  readonly spec_sha256: string;
  readonly ops: readonly string[];
}

export interface ResourceOpSpec {
  readonly method: HttpMethod;
  readonly path: string;
  readonly delivery: IoDeliveryMode;
  readonly idempotency_header?: string | undefined;
  readonly req: SchemaNode;
  readonly res: SchemaNode;
  readonly sim_mock?: JcsValue | undefined;
}

export type WebhookScopeSelector =
  | { readonly scope_key: string; readonly scope_key_from?: never | undefined }
  | { readonly scope_key?: never | undefined; readonly scope_key_from: string };

export interface WebhookSpecBase {
  readonly signature_header: string;
  readonly scheme: WebhookScheme;
  readonly vault_ref: VaultRef | readonly VaultRef[];
  readonly tolerance_seconds: number;
  readonly target: string;
  readonly partition_key_from?: string | undefined;
  readonly payload_map?: Readonly<Record<string, string>> | undefined;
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
      readonly data: TData;
      readonly error_code?: undefined;
      readonly http_status?: number | undefined;
      readonly io_id?: string | undefined;
    }
  | {
      readonly ok: false;
      readonly data?: undefined;
      readonly error_code: string;
      readonly http_status?: number | undefined;
      readonly io_id?: string | undefined;
    };

export interface WebhookEntry {
  readonly resource: ResourceSpec;
  readonly target_schema: SchemaNode;
  readonly require_clean: boolean;
}
