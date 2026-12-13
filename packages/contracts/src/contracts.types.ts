import type { HttpMethod, VaultRef } from "./resource.types";
import type { SchemaNode } from "./schema.types";
import type { ChangeClass, RegistryJson, RiskCard, RuntimeEnv } from "./system.types";
import type { Diagnostic, Principal, Taint } from "./wire.types";

export interface CellMessages {
  readonly _unaugmented?: true | undefined;
}

export interface TopicMessages {
  readonly _unaugmented?: true | undefined;
}

export interface IoOperations {
  readonly _unaugmented?: true | undefined;
}

export interface Views {
  readonly _unaugmented?: true | undefined;
}

export type ResolveAugmentedMap<TMap, TFallback> = Exclude<keyof TMap, "_unaugmented"> extends never
  ? TFallback
  : Omit<TMap, "_unaugmented">;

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
  readonly noSurface?: boolean | undefined;
  readonly tsLibDir?: string | undefined;
  readonly worktreeDir?: string | undefined;
  readonly bundlesDir?: string | undefined;
}

export type VerifyStageName = "compile_ast" | "determinism" | "resources" | "views" | "snapshot" | "scenarios" | "surface_golden";

export interface VerifyStageResult {
  readonly stage: VerifyStageName;
  readonly ok: boolean;
  readonly duration_ms: number;
  readonly diagnostics: readonly Diagnostic[];
}

export interface StagedBundleArtifact {
  readonly bundle_sha256: string;
  readonly staging_dir: string;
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

export type PendingApplyStatus = "pending" | "approved" | "rejected" | "expired";

export interface PendingApplyRow {
  readonly id: string;
  readonly root_id: string;
  readonly bundle_sha256: string;
  readonly base_bundle_sha: string | null;
  readonly env: RuntimeEnv;
  readonly change_class: ChangeClass;
  readonly proposed_by: string;
  readonly created_at: number;
  readonly status: PendingApplyStatus;
}

export interface ApplyOptions {
  readonly env: RuntimeEnv;
  readonly principal: Principal;
  readonly rootId: string;
  readonly proposedBy: string;
  readonly intent?: string | undefined;
  readonly baseBundleSha?: string | undefined;
  readonly stageOnly?: boolean | undefined;
  readonly approvePendingId?: string | undefined;
  readonly rejectPendingId?: string | undefined;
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
  readonly peerUid?: number | undefined;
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

export type CapcliVerb = "init" | "status" | "inspect" | "query" | "emit" | "verify" | "apply" | "permit" | "data" | "up" | "down" | "mcp";

export type DefaultViewId = "overview" | "subsequences" | "diagnostic_trace" | "primitive_failures" | "primitive_cost";

export type ScaffoldTargetKind = "cell" | "scenario" | "fixture" | "mock";

export type PermitSubcommand = "list" | "inspect" | "grant" | "revoke" | "secret-set" | "secret-reload" | "approve";

export type DataSubcommand = "backup" | "restore" | "blob-put" | "blob-get" | "repair" | "reconcile-io";

export type CliFlagValueKind = "string" | "boolean" | "number" | "string_list";

export interface CliFlagSpec {
  readonly cliFlag: string;
  readonly wireKey: string;
  readonly optionKey: string;
  readonly kind: CliFlagValueKind;
  readonly description: string;
  readonly verbs: readonly CapcliVerb[] | "universal";
  readonly headerKey?: string | undefined;
  readonly scaffoldKind?: ScaffoldTargetKind | undefined;
}

export interface CliCommandSpec {
  readonly verb: CapcliVerb;
  readonly kind: "query" | "mutate" | "lifecycle";
  readonly description: string;
  readonly positionalKeys: readonly string[];
  readonly requiredWireKeys: readonly string[];
}
