import type { HttpMethod, VaultRef } from "./resource.types.js";
import type { SchemaNode } from "./schema.types.js";
import type { ChangeClass, RegistryJson, RiskCard, RuntimeEnv } from "./system.types.js";
import type { Diagnostic, JcsValue, Principal, Taint, TransportInvocationResult } from "./wire.types.js";

export interface SourceArchiveEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface SourceArchive {
  readonly entries: readonly SourceArchiveEntry[];
  readonly slice?: string | undefined;
}

export interface VerifyOptions {
  readonly fast?: boolean | undefined;
  readonly contracts_only?: boolean | undefined;
  readonly infer_rights?: boolean | undefined;
  readonly slice?: string | undefined;
  readonly tsLibDir?: string | undefined;
  readonly worktreeDir?: string | undefined;
  readonly bundlesDir?: string | undefined;
}

export type VerifyStageName =
  | "ast_purity"
  | "compile"
  | "determinism"
  | "resources"
  | "view_proof"
  | "view_isolation"
  | "snapshot"
  | "scenarios"
  | "surface_golden";

export interface VerifyStageResult {
  readonly stage: VerifyStageName;
  readonly ok: boolean;
  readonly duration_ms: number;
  readonly diagnostics: readonly Diagnostic[];
  readonly requires_approval?: boolean | undefined;
}

export interface StagedBundleArtifact {
  readonly bundle_sha256: string;
  readonly bundle_dir: string;
  readonly registry: RegistryJson;
  readonly contracts_dts: string;
  readonly cell_js_files: Readonly<Record<string, Uint8Array>>;
  readonly vault_refs: readonly VaultRef[];
}

export interface VerifyReport {
  readonly ok: boolean;
  readonly bundle_sha256: string;
  readonly registry: RegistryJson;
  readonly contracts_dts: string;
  readonly stages: readonly VerifyStageResult[];
  readonly staged_bundle?: StagedBundleArtifact | undefined;
  readonly inferred_rights?: Readonly<Record<string, readonly string[]>> | undefined;
}

export type ApplyDecisionOutcome = "applied" | "pending_approval" | "staged" | "rejected";

export type QueuedApplyStatus = "pending" | "approved" | "rejected" | "expired";

export interface QueuedApplyRow {
  readonly id: string;
  readonly root_id: string;
  readonly bundle_sha256: string;
  readonly base_bundle_sha: string | null;
  readonly env: RuntimeEnv;
  readonly change_class: ChangeClass;
  readonly proposed_by: string;
  readonly created_at: number;
  readonly status: QueuedApplyStatus;
}

export interface ApplyOptions {
  readonly env?: RuntimeEnv | undefined;
  readonly principal: Principal;
  readonly rootId: string;
  readonly proposedBy: string;
  readonly intent?: string | undefined;
  readonly baseBundleSha?: string | null | undefined;
  readonly stage?: boolean | undefined;
  readonly approvePendingId?: string | undefined;
  readonly stateDir: string;
  readonly bundlesDir: string;
  readonly snapshotDir: string;
  readonly worktreeDir?: string | undefined;
}

export interface ApplyResult {
  readonly outcome: ApplyDecisionOutcome;
  readonly bundle_sha256: string;
  readonly change_class: ChangeClass;
  readonly pending_id?: string | undefined;
  readonly risk_card: RiskCard;
  readonly snapshot_id?: string | undefined;
}

export interface OpenApiOpLock {
  readonly op_id: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly req: SchemaNode;
  readonly res: SchemaNode;
}

export interface OpenApiSyncInput {
  readonly resource_id: string;
  readonly source: string;
  readonly ops: readonly string[];
  readonly fetch_remote: boolean;
}

export interface OpenApiSyncResult {
  readonly resource_id: string;
  readonly spec_sha256: string;
  readonly ops: readonly OpenApiOpLock[];
  readonly generated_ts: string;
}

export interface PermitAuthContext {
  readonly bearerToken?: string | undefined;
  readonly hostUid?: number | undefined;
  readonly verifiedIdentity?: string | undefined;
}

interface PermitCore {
  readonly root_id: string;
  readonly principal: Principal;
  readonly taint: Taint;
  readonly scope_key: string;
  readonly turn_budget: number;
}

export interface AuthenticatedPermit extends PermitCore {
  readonly id: string;
  readonly rights: readonly string[];
}

export interface PermitGrantInput extends PermitCore {
  readonly rights: readonly string[];
  readonly webhook_resource?: string | undefined;
  readonly expires_at?: number | undefined;
}

export interface PermitGrantResult extends PermitCore {
  readonly permit_id: string;
  readonly token: string;
}

export interface PermitSummary extends PermitCore {
  readonly id: string;
  readonly rights: readonly string[];
  readonly webhook_resource: string | null;
  readonly paused_until: number | null;
  readonly expires_at: number | null;
  readonly revoked_at: number | null;
}

export type CapcliLifecycleVerb = "init" | "up" | "down";

export type CapcliTransportVerb = "status" | "inspect" | "query" | "emit" | "verify" | "apply" | "permit" | "data";

export type CapcliVerb = CapcliLifecycleVerb | CapcliTransportVerb | "mcp";

export type DefaultViewId = "subsequences" | "inbox" | "dlq" | "quarantined" | "ambiguous" | "pending_applies" | "cell_state" | "turns";

export type ScaffoldTargetKind = "cell" | "scenario" | "fixture" | "mock";

export type PermitSubcommand = "list" | "inspect" | "grant" | "revoke" | "secret-set" | "secret-reload" | "approve";

export type DataSubcommand = "backup" | "restore" | "blob-put" | "blob-get" | "repair" | "reconcile-io";

export type CliFlagValueKind = "string" | "boolean" | "number" | "string_list";

export type CliFlagValueRule =
  | "scope_key"
  | "corr_id"
  | "pick_path"
  | "session_label"
  | "cell_id"
  | "mime_type"
  | "within_duration"
  | "mirror_uri"
  | "rpc_addr"
  | "idempotency_key"
  | "id_token"
  | "sync_token"
  | "sync_have"
  | "after_cursor"
  | "fields_list"
  | "module_id";

export interface CliFlagSpec {
  readonly cli_flag: string;
  readonly wire_key: string;
  readonly kind: CliFlagValueKind;
  readonly description: string;
  readonly verbs: readonly CapcliVerb[] | "universal";
  readonly universal_verbs?: readonly CapcliVerb[] | undefined;
  readonly header_key?: string | undefined;
  readonly enum_values?: readonly string[] | undefined;
  readonly integer?: true | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly value_hint?: string | undefined;
  readonly value_rule?: CliFlagValueRule | undefined;
  readonly value_rule_hint?: string | undefined;
  readonly cli_only?: true | undefined;
  readonly wire_only?: true | undefined;
  readonly global_value?: true | undefined;
}

export interface CliCommandSpec {
  readonly verb: CapcliVerb;
  readonly kind: "query" | "mutate" | "lifecycle" | "mcp";
  readonly description: string;
  readonly positional_keys: readonly string[];
  readonly required_wire_keys: readonly string[];
}

export interface TransportCapabilities {
  readonly baseline: boolean;
  readonly merkle: boolean;
  readonly wal: boolean;
  readonly gate: boolean;
}

export interface CliJsonSchema {
  readonly $schema?: string | undefined;
  readonly type?: string | undefined;
  readonly enum?: readonly JcsValue[] | undefined;
  readonly description?: string | undefined;
  readonly items?: CliJsonSchema | undefined;
  readonly properties?: Readonly<Record<string, CliJsonSchema>> | undefined;
  readonly required?: readonly string[] | undefined;
  readonly additionalProperties?: boolean | CliJsonSchema | undefined;
}

export interface TransportApp<TInput, TProgress = never> {
  readonly name: string;
  readonly version: number;
  readonly capabilities: TransportCapabilities;
  readonly commands: readonly TransportCommandSpec[];
  invoke(input: TInput, onProgress?: (event: TProgress) => void): Promise<TransportInvocationResult>;
}

export interface TransportCommandSpec {
  readonly name: string;
  readonly kind: "query" | "mutate";
  readonly description?: string | undefined;
  readonly input_schema: CliJsonSchema & { readonly type: "object"; readonly properties: Readonly<Record<string, CliJsonSchema>> };
  readonly require_op_id: boolean;
  readonly arg_keys: readonly string[];
}
