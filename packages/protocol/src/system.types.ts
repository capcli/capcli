import type { CellFixtureTurn, CellManifest, CellMessageManifest, ModuleFields, TransitionPair } from "./engine.types.js";
import type { JcsObject, JcsValue, SchemaMetaMap, SchemaNode } from "./wire.types.js";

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

export interface WebhookEntry {
  readonly resource: ResourceSpec;
  readonly target_schema: SchemaNode;
  readonly require_clean: boolean;
}

export type RuntimeEnv = "dev" | "sim" | "prod";

export type SimMode = "mock" | "sandbox" | "dry-run" | "prod-only";

export type TopologyMode = "standalone" | "sharded";

export type JournalArchiveMode = "disabled" | "archive";

export type OutputFormat = "compact" | "json" | "human";

export type ChangeClass = "additive_test" | "additive_surface" | "tightening" | "loosening" | "golden_edit" | "retire";

export type IsolationLevel = "host-confined" | "cooperative" | "required";

export type IsolationProfile = "embedded" | "isolated";

export type ServerKind = "view" | "sink" | "io" | "sql_view";

export interface ServerConfig {
  readonly id: string;
  readonly kind: ServerKind;
  readonly bin?: string | undefined;
  readonly bin_sha256?: string | undefined;
  readonly data_dir: string;
  readonly read_after_write: boolean;
  readonly max_restart_attempts: number;
  readonly max_mem_mb?: number | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly uid?: number | undefined;
  readonly gid?: number | undefined;
}

export type VaultBackend = "plaintext" | "aes256gcm";

export type WorkerSandboxMode = "required" | "cooperative";

export interface VaultConfig {
  readonly backend: VaultBackend;
}

export interface WorkerConfig {
  readonly sandbox: WorkerSandboxMode;
}

export type WaitStatus = "settled" | "parked_gate" | "parked_backoff" | "timeout" | "dead_lettered" | "rejected";

export interface WaitFailure {
  readonly signal_id: string;
  readonly target: string;
  readonly signal_status: string;
  readonly attempts: number;
  readonly error_code?: string | undefined;
  readonly reason?: string | undefined;
}

export interface WaitParkedFields {
  readonly next_deliver_at?: number | undefined;
  readonly reason?: string | undefined;
  readonly retry_after_ms?: number | undefined;
  readonly lease_expires_at?: number | undefined;
}

type WaitNoParkedFields = { readonly [K in keyof WaitParkedFields]?: undefined };

export type WaitOutcome =
  | ({ readonly status: "settled"; readonly failures: readonly [] } & WaitNoParkedFields)
  | ({ readonly status: "parked_gate"; readonly failures: readonly [] } & WaitParkedFields)
  | ({ readonly status: "parked_backoff"; readonly failures: readonly []; readonly next_deliver_at: number } & Omit<
      WaitParkedFields,
      "next_deliver_at"
    >)
  | ({ readonly status: "timeout"; readonly failures: readonly WaitFailure[] } & WaitParkedFields)
  | ({ readonly status: "dead_lettered" | "rejected"; readonly failures: readonly WaitFailure[] } & WaitNoParkedFields);

export interface SystemLimits {
  readonly timeout_ms: number;
  readonly lease_ttl_ms: number;
  readonly max_attempts: number;
  readonly max_prefetch_bytes: number;
  readonly max_call_egress_bytes: number;
  readonly max_indexes: number;
  readonly max_webhook_payload_bytes: number;
  readonly dedup_ttl_ms: number;
  readonly max_pending_applies: number;
  readonly max_journal_hot_days: number;
}

export interface SystemBlobConfig {
  readonly max_upload_bytes: number;
  readonly allowed_mime: readonly string[];
  readonly strict_blob_isolation: boolean;
}

export interface ModuleExportsSpec {
  readonly cells: readonly string[];
  readonly views: readonly string[];
  readonly external_views: readonly string[];
  readonly resources: readonly string[];
}

export interface ModuleManifestEntry {
  readonly id: string;
  readonly source: string;
  readonly sha256: string;
  readonly exports: ModuleExportsSpec;
}

export interface SystemManifest {
  readonly capcli_version: string;
  readonly view_providers?: readonly string[] | undefined;
  readonly modules?: readonly ModuleManifestEntry[] | undefined;
  readonly limits: SystemLimits;
  readonly blobs: SystemBlobConfig;
}

export interface CapcliRootConfig {
  readonly instance_id: string;
  readonly mirror?: string | undefined;
  readonly endpoint?: string | undefined;
  readonly profiles?: Readonly<Record<string, string>> | undefined;
}

export interface EndpointBinding {
  readonly base_url: string;
  readonly egress_hosts: readonly string[];
  readonly allow_http?: boolean | undefined;
}

export interface InstanceConfig {
  readonly env: RuntimeEnv;
  readonly profile: IsolationProfile;
  readonly servers: readonly ServerConfig[];
  readonly mirror_sync: boolean;
  readonly topology_mode: TopologyMode;
  readonly journal_archive_mode: JournalArchiveMode;
  readonly sim: { readonly mode: SimMode };
  readonly endpoints: Readonly<Record<string, EndpointBinding>>;
  readonly vault: VaultConfig;
  readonly bundle?: { readonly public_key?: string | undefined; readonly require_signature?: boolean | undefined } | undefined;
  readonly worker?: WorkerConfig | undefined;
  readonly max_workers: number;
}

export interface RiskCard {
  readonly authority_delta: readonly string[];
  readonly egress_delta: readonly string[];
  readonly golden_changed: readonly string[];
  readonly affected_cells: number;
  readonly unchanged_modules?: readonly string[] | undefined;
  readonly changed_modules?: readonly string[] | undefined;
}

export interface RegistryRefEdge {
  readonly path: string;
  readonly target_cell: string;
}

export type RegistryCellEntry = Omit<CellManifest, "id" | "retired" | "limits"> &
  ModuleFields & {
    readonly retired?: boolean | undefined;
    readonly turn_budget_ceiling?: number | undefined;
    readonly meta?: SchemaMetaMap | undefined;
    readonly refs: readonly RegistryRefEdge[];
    readonly outbound_edges: readonly string[];
    readonly transitions: Readonly<Record<string, readonly TransitionPair[]>>;
    readonly fixtures: readonly CellFixtureTurn[];
  };

export type RegistryColumnType = "string" | "int" | "number" | "boolean" | "json";

export type RegistryFieldClass = "key" | "identity" | "semantic" | "volatile" | "secret" | "noise";

export interface ViewColOpts {
  readonly nullable?: boolean | undefined;
  readonly values?: readonly (string | number | boolean)[] | undefined;
}

export interface RegistryViewColumn extends ViewColOpts {
  readonly name: string;
  readonly type: RegistryColumnType;
  readonly field_class: RegistryFieldClass;
}

export interface RegistryViewParam {
  readonly name: string;
  readonly type: RegistryColumnType;
  readonly optional: boolean;
}

export interface ViewSpec {
  readonly key_col: string;
  readonly key_cell?: string | undefined;
  readonly priority_col?: string | undefined;
  readonly optional_params: readonly string[];
  readonly params?: readonly RegistryViewParam[] | undefined;
  readonly fence_cols: readonly string[];
  readonly volatile_cols: readonly string[];
  readonly secret_cols: readonly string[];
  readonly root_only: boolean;
  readonly columns: readonly RegistryViewColumn[];
}

export interface ResolvedViewSpec extends ViewSpec {
  readonly id: string;
  readonly sql: string;
}

export interface RegistryJson {
  readonly bundle_sha256: string;
  readonly limits: SystemLimits;
  readonly blobs: SystemBlobConfig;
  readonly cells: Readonly<Record<string, RegistryCellEntry>>;
  readonly views: Readonly<Record<string, ViewSpec>>;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly external_views?: Readonly<Record<string, ExternalViewSpec>> | undefined;
  readonly modules?: readonly ModuleManifestEntry[] | undefined;
}

export type BundleMessageSchema = Omit<CellMessageManifest, "prefetch">;

export type BundleCellSchema = Pick<CellManifest, "schema_ver" | "concurrency" | "state_schema" | "meta" | "retired"> &
  ModuleFields & {
    readonly field_classes: Readonly<Record<string, RegistryFieldClass>>;
    readonly messages: Readonly<Record<string, BundleMessageSchema>>;
  };

export type BundleViewSchema = Pick<ViewSpec, "key_col" | "key_cell" | "optional_params" | "columns"> & ModuleFields;

export interface BundleSchema {
  readonly bundle_sha256: string | null;
  readonly cells: Readonly<Record<string, BundleCellSchema>>;
  readonly views: Readonly<Record<string, BundleViewSchema>>;
}

export type TaintPolicy = "aggregate" | "clean_only";

export interface ExternalViewSpec {
  readonly provider: string;
  readonly view: string;
  readonly doc: string;
  readonly taint_policy: TaintPolicy;
  readonly params: SchemaNode;
  readonly row: SchemaNode;
  readonly sim_mock: readonly JcsObject[];
}

export type InitProfileName = "minimal" | "knowledge-graph" | "observability";

export type TemplateServerSpec = Pick<
  ServerConfig,
  "id" | "bin_sha256" | "read_after_write" | "max_restart_attempts" | "max_mem_mb" | "env"
> & {
  readonly kind: "view" | "sink";
  readonly bin: string;
};

export interface InitTemplateManifest {
  readonly version: 1;
  readonly name: string;
  readonly description: string;
  readonly view_providers?: readonly string[] | undefined;
  readonly files: readonly string[];
  readonly files_sha256?: Readonly<Record<string, string>> | undefined;
  readonly servers?: readonly TemplateServerSpec[] | undefined;
}

export interface UrlSearchParamsLike {
  readonly size: number;
  get(name: string): string | null;
  getAll(name: string): string[];
  has(name: string, value?: string): boolean;
  toString(): string;
}

export interface UrlLike {
  readonly href: string;
  readonly origin: string;
  readonly protocol: string;
  readonly username: string;
  readonly password: string;
  readonly host: string;
  readonly hostname: string;
  readonly port: string;
  readonly pathname: string;
  readonly search: string;
  readonly searchParams: UrlSearchParamsLike;
  readonly hash: string;
  toJSON(): string;
}
