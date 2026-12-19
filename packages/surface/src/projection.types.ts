import type {
  CellConcurrency,
  CellLifecycle,
  Effect,
  ExpectedEffectSpec,
  JcsObject,
  JournalOutcome,
  LiveCellSummary,
  PendingApplyRow,
  PermitSummary,
  Principal,
  RegistryCellEntry,
  SimulateTurnResult,
  Taint,
  VaultRef,
  VerifyStageResult,
} from "@capcli/protocol";

export interface CoveragePermitInput {
  readonly id: string;
  readonly principal: Principal;
  readonly taint: Taint;
  readonly scope_key: string;
  readonly rights: readonly string[];
}

export interface CellCoverageSummary {
  readonly covered: readonly string[];
  readonly missing: readonly { readonly msg: string; readonly missing_right: string }[];
  readonly total: number;
  readonly perMessage: Readonly<Record<string, { readonly covered: boolean; readonly missing_right?: string }>>;
}

export interface RegistryResourceEntry {
  readonly id: string;
  readonly ops: readonly string[];
  readonly openapi_lock_sha: string | null;
  readonly vault_refs: readonly VaultRef[];
  readonly has_webhook: boolean;
}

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
  readonly views: readonly string[];
  readonly resources: readonly CapsResourceEntry[];
  readonly pending_applies: readonly PendingApplyRow[];
}

export interface ObservedTransition {
  readonly msg: string;
  readonly from_status: string | null;
  readonly to_status: string;
  readonly count: number;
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
  readonly lifecycle: CellLifecycle;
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

export interface DerivedRemedy {
  readonly remedy: string;
  readonly next_command: string;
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

export interface InspectCellTurnsResult {
  readonly target: string;
  readonly total: number;
  readonly turns: readonly {
    readonly ingest_ts: number;
    readonly turn_id: string;
    readonly outcome: JournalOutcome;
    readonly error_code: string | null;
    readonly target: string;
    readonly cell_type: string;
    readonly scope_key: string;
    readonly permit_id: string;
  }[];
}

export interface InspectResourceResult {
  readonly resource_id: string;
  readonly static: RegistryResourceEntry;
  readonly live: { readonly ambiguous: number };
}

export interface InspectPermitResult {
  readonly permit: PermitSummary;
  readonly recent_turns?: InspectCellTurnsResult | undefined;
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

export type InspectTargetResolution =
  | { readonly kind: "cell"; readonly cellId: string }
  | { readonly kind: "turn"; readonly turnId: string }
  | { readonly kind: "corr"; readonly corrId: string }
  | { readonly kind: "permit"; readonly permitId: string }
  | { readonly kind: "session"; readonly sessionId: string }
  | { readonly kind: "resource_meta"; readonly resourceId: string }
  | { readonly kind: "view_meta"; readonly viewId: string }
  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject };
