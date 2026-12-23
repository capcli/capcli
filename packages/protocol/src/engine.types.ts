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
  readonly active_bundle_sha: string | null;
  readonly instance_config_json: string;
  readonly mirror_epoch: number;
  readonly mirror_gen: number;
  readonly heartbeat_ts: number;
}

export interface ViewDefinition {
  readonly id: string;
  readonly sql: string;
  readonly key_col: string;
  readonly key_cell?: string | undefined;
  readonly priority_col?: string | undefined;
  readonly optional_params: readonly string[];
  readonly params?: readonly RegistryViewParam[] | undefined;
  readonly columns?: readonly RegistryViewColumn[] | undefined;
  readonly fence_cols: readonly string[];
  readonly volatile_cols: readonly string[];
  readonly root_only?: boolean | undefined;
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
  readonly dedupGlobal?: boolean | undefined;
  readonly priority?: SignalPriority | undefined;
  readonly precondition?: SignalPrecondition | undefined;
  readonly auditMetaJson?: string | undefined;
  readonly nowMs?: number | undefined;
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

export type ReconcileIoInput =
  | { readonly ioId: string; readonly resolution: "ok"; readonly payload?: JcsValue | undefined }
  | { readonly ioId: string; readonly resolution: "fail"; readonly errorCode?: DiagnosticCode | undefined };

export interface WebhookIngressInput {
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBody: string;
  readonly nowMs: number;
}

export interface WebhookIngressResult {
  readonly httpStatus: 202 | 400 | 401 | 413 | 415 | 429;
  readonly signalId?: string | undefined;
  readonly deduplicated?: boolean | undefined;
}

export interface WebhookServerHandle {
  readonly addr: string;
  readonly stop: () => Promise<void>;
}
