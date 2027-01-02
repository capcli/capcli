import type { ChangeClass, HttpMethod, RegistryJson, RiskCard, RuntimeEnv, VaultRef } from "./system.types.js";
import type { Diagnostic, Principal, SchemaNode, Taint } from "./wire.types.js";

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
  readonly ts_lib_dir?: string | undefined;
  readonly worktree_dir?: string | undefined;
  readonly bundles_dir?: string | undefined;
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
  readonly root_id: string;
  readonly proposed_by: string;
  readonly intent?: string | undefined;
  readonly base_bundle_sha?: string | null | undefined;
  readonly stage?: boolean | undefined;
  readonly approve_pending_id?: string | undefined;
  readonly state_dir: string;
  readonly bundles_dir: string;
  readonly snapshot_dir: string;
  readonly worktree_dir?: string | undefined;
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
  readonly bearer_token?: string | undefined;
  readonly host_uid?: number | undefined;
  readonly verified_identity?: string | undefined;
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
