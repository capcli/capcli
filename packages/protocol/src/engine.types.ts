import type { AppliedBundleInput } from "./engine-lifecycle.types.js";
import type { IoReply } from "./resource.types.js";
import type { SchemaNode } from "./schema.types.js";
import type { RegistryViewColumn, RegistryViewParam } from "./system.types.js";
import type { DiagnosticCode, JcsObject, JcsValue, SignalPrecondition, SignalPriority, Taint } from "./wire.types.js";

export interface EngineStoreHandle {
  readonly dbPath: string;
  readonly close: () => void;
}

export interface BlobRow {
  readonly sha256: string;
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly created_at: number;
}

export type BundleRow = AppliedBundleInput & { readonly created_at: number };

export interface RuntimeMetaRow {
  readonly id: 1;
  readonly instance_id: string;
  readonly write_seq: number;
  readonly commit_seq: number;
  readonly active_bundle_sha: string | null;
  readonly instance_config_json: string;
  readonly mirror_epoch: number;
  readonly mirror_gen: number;
  readonly heartbeat_ts: number;
}

export interface ViewQueryInput {
  readonly scope_key: string;
  readonly params: JcsObject;
  readonly limit?: number | undefined;
  readonly after_key?: string | undefined;
  readonly cut_key?: string | undefined;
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
  readonly degraded?: boolean | undefined;
  readonly quarantined_count?: number | undefined;
  readonly taint?: Taint | undefined;
}

export interface AdmissionEmitInput {
  readonly target: string;
  readonly payload: JcsValue;
  readonly schema: SchemaNode;
  readonly permit_id: string;
  readonly signal_id: string;
  readonly taint: Taint;
  readonly require_clean?: boolean | undefined;
  readonly scope_key: string;
  readonly corr_id?: string | undefined;
  readonly dedup_key?: string | undefined;
  readonly dedup_global?: boolean | undefined;
  readonly priority?: SignalPriority | undefined;
  readonly precondition?: SignalPrecondition | undefined;
  readonly audit_meta_json?: string | undefined;
  readonly now_ms?: number | undefined;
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

export type IoExecutionResult =
  | {
      readonly status: "done";
      readonly http_status?: number | undefined;
      readonly error_code?: undefined;
      readonly next_deliver_at?: undefined;
      readonly reply_payload?: IoReply | undefined;
    }
  | {
      readonly status: "retry";
      readonly http_status?: number | undefined;
      readonly error_code: DiagnosticCode;
      readonly next_deliver_at: number;
      readonly reply_payload?: IoReply | undefined;
    }
  | {
      readonly status: "ambiguous" | "failed";
      readonly http_status?: number | undefined;
      readonly error_code: DiagnosticCode;
      readonly next_deliver_at?: undefined;
      readonly reply_payload?: IoReply | undefined;
    };

export type ReconcileIoInput =
  | { readonly io_id: string; readonly resolution: "ok"; readonly payload?: JcsValue | undefined }
  | { readonly io_id: string; readonly resolution: "fail"; readonly error_code?: DiagnosticCode | undefined };

export interface WebhookIngressInput {
  readonly headers: Readonly<Record<string, string>>;
  readonly raw_body: string;
  readonly now_ms: number;
}

export interface WebhookIngressResult {
  readonly http_status: 202 | 400 | 401 | 413 | 415 | 429;
  readonly signal_id?: string | undefined;
  readonly deduplicated?: boolean | undefined;
}

export interface WebhookServerHandle {
  readonly addr: string;
  readonly stop: () => Promise<void>;
}

/** Parsed view-definition projection executed by sql-view-server; kernel registry carries the same form. */
export interface EngineRegistryView {
  readonly keyCol: string;
  readonly keyCell?: string | undefined;
  readonly priorityCol?: string | undefined;
  readonly optionalParams: readonly string[];
  readonly params?: readonly RegistryViewParam[] | undefined;
  readonly columns: readonly RegistryViewColumn[];
  readonly fenceCols: readonly string[];
  readonly volatileCols: readonly string[];
  readonly secretCols: readonly string[];
  readonly rootOnly: boolean;
}

export interface ResolvedViewEntry extends EngineRegistryView {
  readonly id: string;
  readonly sql: string;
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

/** Outbox row projection io-server executes; mirrors the kernel lease fields it needs. */
export interface IoOutboxRowLike {
  readonly id: string;
  readonly signal_id: string;
  readonly resource_id: string;
  readonly op: string;
  readonly scope_key: string;
  readonly req_json: string;
  readonly reply_to: string;
  readonly idempotency_key: string;
  readonly attempts: number;
}

export interface IoOutboxQuotaRecord {
  readonly row: IoOutboxRowLike;
  /** Kernel permit that owns the row; empty over IPC (kernel revokes on secret-leak settle). */
  readonly permitId: string;
  readonly minCount: number;
  readonly monthCount: number;
}
