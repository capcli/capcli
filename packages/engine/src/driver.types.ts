import type {
  CellMode,
  DiagnosticCode,
  IoReply,
  JcsObject,
  JcsValue,
  Principal,
  SchemaNode,
  SignalPrecondition,
  SignalPriority,
  Taint,
  TransitionPair,
  ViewFenceSpec,
} from "@capcli/protocol";
import type { BlobRow, IoOutboxRow } from "./store.types";

export interface ViewDefinition {
  readonly id: string;
  readonly sql: string;
  readonly keyCol: string;
  readonly keyCell?: string | undefined;
  readonly priorityCol?: string | undefined;
  readonly optionalParams: readonly string[];
  readonly fenceCols: readonly string[];
  readonly volatileCols: readonly string[];
}

export interface ViewQueryInput {
  readonly scopeKey: string;
  readonly params: JcsObject;
  readonly limit?: number | undefined;
  readonly afterKey?: string | undefined;
  readonly cutKey?: string | undefined;
}

export interface ViewPagination {
  readonly has_more: boolean;
  readonly next_cursor: string | null;
}

export interface ViewEnvelope {
  readonly items: readonly JcsObject[];
  readonly pagination: ViewPagination;
  readonly view_sha256: string;
  readonly result_sha256: string;
  readonly read_epoch: number;
  readonly stale_snapshot?: boolean | undefined;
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

export interface AdmissionEmitInput {
  readonly target: string;
  readonly payload: JcsValue;
  readonly schema: SchemaNode;
  readonly permitId: string;
  readonly signalId: string;
  readonly taint: Taint;
  readonly requireClean?: boolean | undefined;
  readonly scopeKey: string;
  readonly corrId?: string | undefined;
  readonly dedupKey?: string | undefined;
  readonly priority?: SignalPriority | undefined;
  readonly precondition?: SignalPrecondition | undefined;
  readonly auditMetaJson?: string | undefined;
}

export interface AdmissionEmitResult {
  readonly signal_id: string;
  readonly corr_id: string;
  readonly state_modified: boolean;
  readonly deduplicated: boolean;
}

export interface DispatchCycleResult {
  readonly claimed: number;
  readonly committed: number;
  readonly failed: number;
}

export interface IoExecutionResult {
  readonly status: "done" | "retry" | "ambiguous" | "failed";
  readonly http_status?: number | undefined;
  readonly error_code?: DiagnosticCode | undefined;
  readonly next_deliver_at?: number | undefined;
  readonly reply_payload?: IoReply | undefined;
}

export interface ReconcileIoInput {
  readonly ioId: string;
  readonly resolution: "ok" | "fail";
  readonly payload?: JcsValue | undefined;
}

export interface WebhookIngressInput {
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBody: string;
  readonly sourceIp: string;
  readonly nowMs: number;
}

export interface WebhookIngressResult {
  readonly httpStatus: 202 | 400 | 401 | 413 | 429;
  readonly signalId?: string | undefined;
}

export interface MirrorHead {
  readonly epoch: number;
  readonly holder_id: string;
  readonly gen: number;
  readonly wal_bytes: number;
  readonly base_key: string;
  readonly heartbeat_ts: number;
  readonly etag?: string | undefined;
}

export interface MirrorConfig {
  readonly uri: string;
  readonly region?: string | undefined;
  readonly sync?: boolean | undefined;
}

export interface LifecycleSweepResult {
  readonly tombstonesDeleted: number;
  readonly blobsDeleted: number;
  readonly archivedJournalRows: number;
}

export interface SnapshotBackupResult {
  readonly snapshotId: string;
  readonly filePath: string;
}

export interface WebhookServerHandle {
  readonly addr: string;
  readonly stop: () => Promise<void>;
}

export interface CellRepairResult {
  readonly cell_type: string;
  readonly partition_key: string;
  readonly status: "active";
  readonly dropped_poison: boolean;
}

export interface PrometheusSnapshot {
  readonly quarantined_cells: number;
  readonly dlq_depth: number;
  readonly ambiguous_io: number;
  readonly wal_bytes: number;
  readonly free_disk_pct: number;
  readonly secret_leaks: number;
}

export interface AppliedBundleInput {
  readonly bundle_sha256: string;
  readonly registry_json: string;
  readonly contracts_dts: string;
  readonly artifacts_zst: Uint8Array;
}

export interface BlobRefInput {
  readonly scopeKey: string;
  readonly refKind: string;
  readonly refId: string;
}

export interface BootPragmaSnapshot {
  readonly journalMode: string;
  readonly synchronous: number;
  readonly userVersion: number;
}

export interface ScopedBlobRecord {
  readonly blob: BlobRow;
  readonly scopes: readonly string[];
}

export interface IoOutboxQuotaRecord {
  readonly row: IoOutboxRow;
  readonly minCount: number;
  readonly monthCount: number;
}

export interface ReadonlyViewRows {
  readonly items: readonly JcsObject[];
  readonly readEpoch: number;
  readonly staleSnapshot: boolean;
}

export interface HttpTransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface AdmissionContext {
  readonly liveEpoch: number;
  readonly fenceCols: readonly string[];
  readonly targetKey: string;
}

export interface ClaimedTurnContext {
  readonly cellMode: CellMode;
  readonly requiredRights: readonly string[];
  readonly requireClean: boolean;
  readonly inboundRequireRight?: string | undefined;
  readonly signalTaint: Taint;
  readonly signalScopeKey: string;
  readonly permitScopeKey: string;
  readonly permitRevoked: boolean;
  readonly permitPausedUntil: number | null;
  readonly permitExpiresAt: number | null;
  readonly permitBudget: number;
  readonly fence: ViewFenceSpec | null;
  readonly actualSyncSha256: string;
  readonly liveEpoch: number;
  readonly expectedEpoch?: number | undefined;
  readonly preStateStatus: string | null;
  readonly allowedTransitions: readonly TransitionPair[];
  readonly vaultLiterals: readonly string[];
}

export interface S3GetObjectResult {
  readonly bytes: Uint8Array;
  readonly etag: string | null;
}
