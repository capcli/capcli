import type { ChangeClass, HttpMethod, Principal, RiskCard, RuntimeEnv, SchemaNode } from "@capcli/protocol";

export type PendingApplyStatus = "pending" | "approved" | "rejected" | "expired";

export interface PendingApplyRow {
  readonly id: string;
  readonly bundle_sha256: string;
  readonly base_bundle_sha: string | null;
  readonly env: RuntimeEnv;
  readonly change_class: ChangeClass;
  readonly proposed_by: string;
  readonly created_at: number;
  readonly status: PendingApplyStatus;
}

export type ApplyDecisionOutcome = "applied" | "pending_approval" | "staged" | "rejected";

export interface ApplyOptions {
  readonly env: RuntimeEnv;
  readonly principal: Principal;
  readonly proposedBy: string;
  readonly baseBundleSha?: string | undefined;
  readonly stageOnly?: boolean | undefined;
  readonly approvePendingId?: string | undefined;
  readonly rejectPendingId?: string | undefined;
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

export interface ThrashCheckResult {
  readonly blocked: boolean;
  readonly denial_count: number;
  readonly paused_until: number | null;
}
