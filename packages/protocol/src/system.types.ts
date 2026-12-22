import type {
  CellConcurrency,
  CellMessageManifest,
  CellSubscribeManifest,
  ExpectedEffectSpec,
  PrefetchBindingSpec,
  TransitionPair,
} from "./cell.types.js";
import type { ResourceSpec } from "./resource.types.js";
import type { SchemaNode } from "./schema.types.js";
import type { JcsObject, JcsValue, Taint } from "./wire.types.js";

export type RuntimeEnv = "dev" | "sim" | "prod";

export type SimMode = "mock" | "sandbox" | "dry-run" | "prod-only";

export type TopologyMode = "standalone" | "sharded";

export type JournalArchiveMode = "disabled" | "archive";

export type OutputFormat = "compact" | "json" | "human";

export type ChangeClass = "additive_test" | "additive_surface" | "tightening" | "loosening" | "golden_edit" | "retire";

export type IsolationLevel = "host-confined" | "cooperative";

export type VaultBackend = "plaintext" | "env_or_host_store" | "aes256gcm";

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

export interface WaitOutcome {
  readonly status: WaitStatus;
  readonly failures: readonly WaitFailure[];
  readonly next_deliver_at?: number | undefined;
  readonly reason?: string | undefined;
  readonly retry_after_ms?: number | undefined;
  readonly lease_expires_at?: number | undefined;
}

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

export interface SystemManifest {
  readonly capcli_version: string;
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
  readonly baseUrl: string;
  readonly egressHosts: readonly string[];
  readonly allowHttp?: boolean | undefined;
}

export interface InstanceConfig {
  readonly env: RuntimeEnv;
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
}

export interface RegistryRefEdge {
  readonly path: string;
  readonly target_cell: string;
}

export interface RegistryFixtureEntry {
  readonly name: string;
  readonly golden: boolean;
  readonly schema_ver?: number | undefined;
  readonly state: JcsValue | null;
  readonly message: string;
  readonly payload: JcsValue;
  readonly prefetched?: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined;
  readonly taint?: Taint | undefined;
  readonly ts?: number | undefined;
  readonly expect_effects: readonly ExpectedEffectSpec[];
}

export interface RegistryCellEntry {
  readonly doc: string;
  readonly summary?: string | undefined;
  readonly supersedes?: string | undefined;
  readonly schema_ver: number;
  readonly concurrency: CellConcurrency;
  readonly retired?: boolean | undefined;
  readonly turn_budget_ceiling?: number | undefined;
  readonly required_rights: readonly string[];
  readonly prefetch?: Readonly<Record<string, PrefetchBindingSpec>> | undefined;
  readonly indexes: readonly (string | readonly string[])[];
  readonly refs: readonly RegistryRefEdge[];
  readonly outbound_edges: readonly string[];
  readonly transitions: Readonly<Record<string, readonly TransitionPair[]>>;
  readonly state_schema: SchemaNode | null;
  readonly messages: Readonly<Record<string, CellMessageManifest>>;
  readonly subscribes: Readonly<Record<string, CellSubscribeManifest>>;
  readonly fixtures: readonly RegistryFixtureEntry[];
}

export interface RegistryViewColumn {
  readonly name: string;
  readonly type: "string" | "int" | "number" | "boolean" | "json";
  readonly field_class: "key" | "identity" | "semantic" | "volatile" | "secret" | "noise";
  readonly nullable?: boolean | undefined;
  readonly values?: readonly (string | number | boolean)[] | undefined;
}

export interface RegistryViewParam {
  readonly name: string;
  readonly type: "string" | "int" | "number" | "boolean" | "json";
  readonly optional: boolean;
}

export interface RegistryViewEntry {
  readonly key_col: string;
  readonly key_cell?: string | undefined;
  readonly priority_col?: string | undefined;
  readonly optional_params: readonly string[];
  readonly params?: readonly RegistryViewParam[] | undefined;
  readonly fence_cols: readonly string[];
  readonly root_only?: boolean | undefined;
  readonly columns: readonly RegistryViewColumn[];
}

export interface RegistryJson {
  readonly bundle_sha256: string;
  readonly limits: SystemLimits;
  readonly blobs: SystemBlobConfig;
  readonly cells: Readonly<Record<string, RegistryCellEntry>>;
  readonly views: Readonly<Record<string, RegistryViewEntry>>;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
}
