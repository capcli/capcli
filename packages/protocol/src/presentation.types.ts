import type { CellConcurrency, ExpectedEffectSpec } from "./cell.types.js";
import type { LiveCellSummary, ObservedTransition, SimulateTurnResult } from "./engine-lifecycle.types.js";
import type { CapcliVerb, QueuedApplyRow, VerifyReport } from "./protocol.types.js";
import type { VaultRef } from "./resource.types.js";
import type { RegistryCellEntry } from "./system.types.js";
import type { Diagnostic, DiagnosticCode, Effect, ExitCode, JcsObject, JcsValue, JournalOutcome } from "./wire.types.js";

export interface CapsCoverage {
  readonly covered: number;
  readonly total: number;
}

export interface CapsCellEntry {
  readonly id: string;
  readonly schema_ver: number;
  readonly summary: string;
  readonly retired: boolean;
  readonly rows: number;
  readonly status_counts: Readonly<Record<string, number>>;
  readonly quarantined: number;
  readonly dlq: number;
  readonly can_invoke: CapsCoverage;
  readonly in_slice?: boolean | undefined;
}

export interface CapsResourceEntry {
  readonly id: string;
  readonly ops_count: number;
  readonly ambiguous: number;
}

export interface CapsResult {
  readonly session?: string | undefined;
  readonly attention_only: boolean;
  readonly slice?: string | undefined;
  readonly cells: readonly CapsCellEntry[];
  readonly cells_total: number;
  readonly has_more: boolean;
  readonly views: readonly string[];
  readonly resources: readonly CapsResourceEntry[];
  readonly pending_applies: readonly QueuedApplyRow[];
}

export interface InspectHandleEntry {
  readonly msg: string;
  readonly transitions: readonly { readonly from: string; readonly to: string; readonly observed: number }[];
  readonly require_clean: boolean;
  readonly require_right?: string | undefined;
  readonly covered: boolean;
  readonly missing_right?: string | undefined;
}

export interface InspectCellResult {
  readonly id: string;
  readonly schema_ver: number;
  readonly doc: string;
  readonly summary?: string | undefined;
  readonly concurrency: CellConcurrency;
  readonly retired: boolean;
  readonly indexes: RegistryCellEntry["indexes"];
  readonly refs: RegistryCellEntry["refs"];
  readonly rights: readonly string[];
  readonly prefetch: RegistryCellEntry["prefetch"];
  readonly subscribes: readonly string[];
  readonly permit_id: string;
  readonly can_invoke: CapsCoverage;
  readonly transitions_applicable: boolean;
  readonly handles: readonly InspectHandleEntry[];
  readonly observed_transitions: readonly ObservedTransition[];
  readonly coverage: {
    readonly covered: readonly string[];
    readonly missing: readonly { readonly msg: string; readonly missing_right: string }[];
  };
  readonly fixtures: readonly {
    readonly name: string;
    readonly golden: boolean;
    readonly expect_effects: readonly ExpectedEffectSpec[];
  }[];
  readonly live: LiveCellSummary;
}

export interface InspectTurnResult {
  readonly turn_id: string;
  readonly signal_id: string;
  readonly corr_id: string;
  readonly target: string;
  readonly cell_type: string;
  readonly scope_key: string;
  readonly permit_id: string;
  readonly outcome: JournalOutcome;
  readonly error_code: string | null;
  readonly duration_ms: number;
  readonly budget_spent: number;
  readonly pre_state_json: string | null;
  readonly state_diff_json: string | null;
  readonly remedy: string;
  readonly next_command: string;
  readonly required_right?: string | undefined;
  readonly held_rights?: readonly string[] | undefined;
}

export type VerifyPresentation = Omit<VerifyReport, "registry" | "contracts_dts" | "staged_bundle">;

export interface RegistryResourceEntry {
  readonly id: string;
  readonly ops: readonly string[];
  readonly openapi_lock_sha: string | null;
  readonly vault_refs: readonly VaultRef[];
  readonly has_webhook: boolean;
}

export interface InspectResourceResult {
  readonly resource_id: string;
  readonly static: RegistryResourceEntry;
  readonly live: { readonly ambiguous: number };
}

export interface InspectSessionResult {
  readonly session_id: string;
  readonly turns: number;
  readonly outcomes: Readonly<Record<string, number>>;
  readonly last_error: string | null;
  readonly last_remedy: string | null;
  readonly last_turn_id: string | null;
}

export interface InspectCorrSignal {
  readonly signal_id: string;
  readonly target: string;
  readonly status: string;
  readonly attempts: number;
  readonly deliver_at: number;
  readonly leased_until: number | null;
}

export interface InspectCorrResult {
  readonly corr_id: string;
  readonly turns: readonly InspectTurnResult[];
  readonly signals: readonly InspectCorrSignal[];
  readonly pending_signals: readonly InspectCorrSignal[];
}

export interface DriftEntry {
  readonly kind: "cell" | "view" | "resource";
  readonly id: string;
  readonly change: "added" | "removed" | "changed" | "unchanged";
  readonly detail: string;
}

export type FixtureDryRunResult =
  | (SimulateTurnResult & { readonly match: true })
  | (SimulateTurnResult & {
      readonly match: false;
      readonly drift: { readonly expected: readonly Effect["kind"][]; readonly got: readonly Effect["kind"][] };
    });

export type SurfacePresentation =
  | { readonly kind: "caps"; readonly value: CapsResult }
  | { readonly kind: "drift"; readonly value: readonly DriftEntry[] }
  | { readonly kind: "inspect_cell"; readonly value: InspectCellResult }
  | { readonly kind: "inspect_turn"; readonly value: InspectTurnResult }
  | { readonly kind: "inspect_session"; readonly value: InspectSessionResult }
  | { readonly kind: "inspect_corr"; readonly value: InspectCorrResult }
  | { readonly kind: "inspect_resource"; readonly value: InspectResourceResult }
  | { readonly kind: "dry_run"; readonly value: SimulateTurnResult | FixtureDryRunResult }
  | { readonly kind: "verify"; readonly value: VerifyPresentation };

export interface SyncFrameShape {
  readonly kind: "snapshot" | "delta" | "unchanged" | "plan" | "ambiguous";
  readonly token: string | null;
  readonly text: string;
  readonly json: string;
}

export interface SnapshotFrame extends SyncFrameShape {
  readonly kind: "snapshot";
  readonly token: null;
}

export interface VerbResult<SyncFrame extends SyncFrameShape = SyncFrameShape> {
  readonly verb: CapcliVerb;
  readonly stateModified: boolean;
  readonly data: JcsObject;
  readonly presentation?: SurfacePresentation | undefined;
  readonly entities?: readonly JcsObject[] | undefined;
  readonly syncFrame?: SyncFrame | undefined;
  readonly clientFiles?: Readonly<Record<string, string>> | undefined;
  readonly failure?:
    | {
        readonly code: DiagnosticCode;
        readonly exitCode: ExitCode;
        readonly remedy: string;
        readonly nextCommand?: string | undefined;
        readonly retryable?: boolean | undefined;
      }
    | undefined;
  readonly nextCommand: string;
}

export interface FailureDetailsShape {
  readonly retryAfterMs?: number | undefined;
  readonly hint?: string | undefined;
  readonly expected?: string | undefined;
  readonly actual?: string | undefined;
  readonly opId?: string | undefined;
}

export type CaughtFailure<Details extends FailureDetailsShape = FailureDetailsShape> =
  | { readonly kind: "capcli"; readonly diagnostic: Diagnostic; readonly exitCode: ExitCode }
  | {
      readonly kind: "dyffr";
      readonly mappedCode: DiagnosticCode | null;
      readonly code: string;
      readonly retryable: boolean;
      readonly message: string;
      readonly details: Details;
    }
  | { readonly kind: "other"; readonly message: string };

export interface RpcRemoteResult {
  readonly state_modified: boolean;
  readonly data: JcsValue;
}

export type TransportOutcome = "OK" | "ERROR" | "CONFLICT" | "GATE_TIMEOUT" | "AMBIGUOUS_COMMIT";

export interface TransportErrorPayload {
  readonly code: string;
  readonly retryable: boolean;
  readonly retry_after_ms?: number | undefined;
  readonly trace_id: string;
  readonly hint?: string | undefined;
  readonly expected?: string | undefined;
  readonly actual?: string | undefined;
  readonly op_id?: string | undefined;
}

export interface TransportInvocationResult<Frame extends SyncFrameShape = SyncFrameShape> {
  readonly outcome: TransportOutcome;
  readonly exitCode: ExitCode;
  readonly frame?: Frame | undefined;
  readonly renderEntities?: readonly JcsObject[] | undefined;
  readonly error?: TransportErrorPayload | undefined;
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
