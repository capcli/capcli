import type { HttpMethod, VaultRef } from "./resource.types.js";
import type { SchemaNode } from "./schema.types.js";
import type { ChangeClass, RegistryJson, RiskCard, RuntimeEnv } from "./system.types.js";
import type { Diagnostic, JcsValue, Principal, Taint } from "./wire.types.js";

export interface SourceArchiveEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface SourceArchive {
  readonly entries: readonly SourceArchiveEntry[];
  readonly sliceCell?: string | undefined;
}

export interface VerifyOptions {
  readonly fast?: boolean | undefined;
  readonly contractsOnly?: boolean | undefined;
  readonly inferRights?: boolean | undefined;
  readonly sliceCell?: string | undefined;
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
  readonly stageOnly?: boolean | undefined;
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

export interface AuthenticatedPermit {
  readonly id: string;
  readonly root_id: string;
  readonly principal: Principal;
  readonly taint: Taint;
  readonly scope_key: string;
  readonly rights: readonly string[];
  readonly turn_budget: number;
}

export interface PermitGrantInput {
  readonly root_id: string;
  readonly principal: Principal;
  readonly taint: Taint;
  readonly scope_key: string;
  readonly rights: readonly string[];
  readonly turn_budget: number;
  readonly webhook_resource?: string | undefined;
  readonly expires_at?: number | undefined;
}

export interface PermitGrantResult {
  readonly permit_id: string;
  readonly token: string;
  readonly root_id: string;
  readonly principal: Principal;
  readonly taint: Taint;
  readonly scope_key: string;
  readonly turn_budget: number;
}

export interface PermitSummary {
  readonly id: string;
  readonly root_id: string;
  readonly principal: Principal;
  readonly taint: Taint;
  readonly scope_key: string;
  readonly rights: readonly string[];
  readonly webhook_resource: string | null;
  readonly turn_budget: number;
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
  | "fields_list";

export interface CliFlagSpec {
  readonly cliFlag: string;
  readonly wireKey: string;
  readonly kind: CliFlagValueKind;
  readonly description: string;
  readonly verbs: readonly CapcliVerb[] | "universal";
  readonly universalVerbs?: readonly CapcliVerb[] | undefined;
  readonly headerKey?: string | undefined;
  readonly enumValues?: readonly string[] | undefined;
  readonly integer?: true | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly valueHint?: string | undefined;
  readonly valueRule?: CliFlagValueRule | undefined;
  readonly valueRuleHint?: string | undefined;
  readonly cliOnly?: true | undefined;
  readonly wireOnly?: true | undefined;
  readonly globalValue?: true | undefined;
}

export interface CliCommandSpec {
  readonly verb: CapcliVerb;
  readonly kind: "query" | "mutate" | "lifecycle" | "mcp";
  readonly description: string;
  readonly positionalKeys: readonly string[];
  readonly requiredWireKeys: readonly string[];
}

export interface TransportCapabilities {
  readonly baseline: boolean;
  readonly merkle: boolean;
  readonly wal: boolean;
  readonly gate: boolean;
}

export interface JsonSchemaProperty {
  readonly type?: string | undefined;
  readonly enum?: readonly JcsValue[] | undefined;
  readonly description?: string | undefined;
  readonly items?: JsonSchemaProperty | undefined;
  readonly properties?: Readonly<Record<string, JsonSchemaProperty>> | undefined;
  readonly required?: readonly string[] | undefined;
  readonly additionalProperties?: boolean | JsonSchemaProperty | undefined;
}

export interface JsonSchemaObject {
  readonly $schema?: string | undefined;
  readonly type: "object";
  readonly properties: Readonly<Record<string, JsonSchemaProperty>>;
  readonly required?: readonly string[] | undefined;
  readonly additionalProperties?: boolean | undefined;
}

export interface TransportCommandSpec {
  readonly name: string;
  readonly kind: "query" | "mutate";
  readonly description?: string | undefined;
  readonly inputSchema: JsonSchemaObject;
  readonly requireOpId: boolean;
  readonly argKeys: readonly string[];
}
