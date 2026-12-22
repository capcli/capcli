import type {
  CapcliVerb,
  CellConcurrency,
  Diagnostic,
  DiagnosticCode,
  Effect,
  ExitCode,
  JcsObject,
  JcsValue,
  JournalOutcome,
  SimulateTurnResult,
  VerifyStageResult,
} from "@capcli/protocol";
import type { DyffrErrorDetails, FramePayload } from "@dyffr/contracts";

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
  readonly pending_applies: readonly { readonly id: string }[];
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
  readonly subscribes: readonly string[];
  readonly permit_id: string;
  readonly can_invoke: CapsCoverage;
  readonly transitions_applicable: boolean;
  readonly handles: readonly InspectHandleEntry[];
  readonly fixtures: readonly { readonly name: string }[];
  readonly live: { readonly rows: number; readonly quarantined: number; readonly dlq: number };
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

export interface VerifyPresentation {
  readonly bundle_sha256: string;
  readonly ok: boolean;
  readonly stages: readonly VerifyStageResult[];
  readonly inferred_rights?: Readonly<Record<string, readonly string[]>> | undefined;
}

export interface InspectResourceResult {
  readonly resource_id: string;
  readonly static: { readonly ops: readonly string[]; readonly has_webhook: boolean };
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

export interface InspectCorrResult {
  readonly corr_id: string;
  readonly turns: readonly InspectTurnResult[];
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

export interface VerbResult {
  readonly verb: CapcliVerb;
  readonly stateModified: boolean;
  readonly data: JcsObject;
  readonly presentation?: SurfacePresentation | undefined;
  readonly entities?: readonly JcsObject[] | undefined;
  readonly syncFrame?: FramePayload | undefined;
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

export type CaughtFailure =
  | { readonly kind: "capcli"; readonly diagnostic: Diagnostic; readonly exitCode: ExitCode }
  | {
      readonly kind: "dyffr";
      readonly mappedCode: DiagnosticCode | null;
      readonly code: string;
      readonly retryable: boolean;
      readonly message: string;
      readonly details: DyffrErrorDetails;
    }
  | { readonly kind: "other"; readonly message: string };

export interface RpcRemoteResult {
  readonly state_modified: boolean;
  readonly data: JcsValue;
}
