import type { JournalRow } from "@capcli/engine";
import type {
  AuthenticatedPermit,
  CapcliVerb,
  Diagnostic,
  DiagnosticCode,
  Effect,
  ExitCode,
  ExpectedEffectSpec,
  JcsObject,
  JcsValue,
  JournalOutcome,
  OutputFormat,
  PendingApplyRow,
  PermitSummary,
  Principal,
  RegistryCellEntry,
  RuntimeEnv,
  ScaffoldTargetKind,
  Taint,
  VaultRef,
} from "@capcli/protocol";
import type { FramePayload, JsonObject } from "@dyffr/contracts";

export interface VerbResult {
  readonly verb: CapcliVerb;
  readonly stateModified: boolean;
  readonly data: JcsObject;
  readonly entities?: readonly JcsObject[] | undefined;
  readonly syncFrame?: FramePayload | undefined;
  readonly clientFiles?: Readonly<Record<string, string>> | undefined;
  readonly nextCommand: string;
}

export interface VerbCommandOptions {
  readonly env?: RuntimeEnv | undefined;
  readonly permit?: string | undefined;
  readonly scopeKey?: string | undefined;
  readonly intent?: string | undefined;
  readonly corrId?: string | undefined;
  readonly pick?: string | undefined;
  readonly out?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly confirm?: boolean | undefined;
  readonly quiet?: boolean | undefined;
  readonly noColor?: boolean | undefined;
  readonly help?: boolean | undefined;
  readonly sliceCell?: string | undefined;
  readonly seed?: boolean | undefined;
  readonly mirror?: string | undefined;
  readonly refreshSurface?: boolean | undefined;
  readonly fromCorr?: string | undefined;
  readonly toKind?: ScaffoldTargetKind | undefined;
  readonly openapi?: string | undefined;
  readonly ops?: readonly string[] | undefined;
  readonly fetchRemote?: boolean | undefined;
  readonly inferFromProbe?: string | undefined;
  readonly attention?: boolean | undefined;
  readonly caps?: boolean | undefined;
  readonly drift?: boolean | undefined;
  readonly receipt?: boolean | undefined;
  readonly watch?: boolean | undefined;
  readonly fast?: boolean | undefined;
  readonly contractsOnly?: boolean | undefined;
  readonly inferRights?: boolean | undefined;
  readonly noSurface?: boolean | undefined;
  readonly bundleOut?: string | undefined;
  readonly stageOnly?: boolean | undefined;
  readonly approveId?: string | undefined;
  readonly rejectId?: string | undefined;
  readonly expectedEpoch?: number | undefined;
  readonly dedupKey?: string | undefined;
  readonly wait?: boolean | undefined;
  readonly replayDlq?: string | undefined;
  readonly target?: string | undefined;
  readonly session?: string | undefined;
  readonly forPermit?: string | undefined;
  readonly turns?: boolean | undefined;
  readonly within?: string | undefined;
  readonly outcome?: JournalOutcome | undefined;
  readonly limit?: number | undefined;
  readonly fixture?: string | undefined;
  readonly state?: string | undefined;
  readonly principal?: Principal | undefined;
  readonly taint?: Taint | undefined;
  readonly rights?: readonly string[] | undefined;
  readonly turnBudget?: number | undefined;
  readonly webhook?: string | undefined;
  readonly note?: string | undefined;
  readonly mime?: string | undefined;
  readonly dropPoison?: boolean | undefined;
  readonly resolution?: "ok" | "fail" | undefined;
  readonly payload?: string | undefined;
  readonly recovery?: boolean | undefined;
  readonly webhookAddr?: string | undefined;
  readonly rpcAddr?: string | undefined;
  readonly mcpAddr?: string | undefined;
}

export interface ParsedCommand {
  readonly verb: CapcliVerb;
  readonly positional: readonly string[];
  readonly options: VerbCommandOptions;
}

export interface ExtractedShellArgs {
  readonly passthroughArgv: readonly string[];
  readonly permitToken?: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly verb: CapcliVerb;
  readonly positional: readonly string[];
  readonly wireArgs: JsonObject;
  readonly format?: OutputFormat | undefined;
}

export interface RpcFrame {
  readonly verb: CapcliVerb;
  readonly payload: JcsObject;
  readonly format?: OutputFormat | undefined;
  readonly scopeKey?: string | undefined;
  readonly intent?: string | undefined;
  readonly response?: VerbResult | undefined;
}

export interface RpcServerHandle {
  readonly endpoint: string;
  readonly stop: () => Promise<void>;
}

export interface SurfaceContext {
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly storePath: string;
  readonly isTty: boolean;
  readonly endpoint?: string | undefined;
  readonly permitToken?: string | undefined;
  readonly peerUid?: number | undefined;
  readonly hostUid?: number | undefined;
  readonly preAuth?: AuthenticatedPermit | undefined;
  readonly remoteMode?: boolean | undefined;
  readonly traceId?: string | undefined;
}

export type CaughtFailure =
  | { readonly kind: "capcli"; readonly diagnostic: Diagnostic; readonly exitCode: ExitCode }
  | { readonly kind: "viewsig"; readonly code: string; readonly message: string }
  | { readonly kind: "other"; readonly message: string };

export interface DaemonStartOptions {
  readonly env: RuntimeEnv;
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly mirrorUri?: string | undefined;
  readonly webhookAddr: string;
  readonly rpcAddr?: string | undefined;
  readonly recovery?: boolean | undefined;
}

export interface DaemonHandle {
  readonly rpcEndpoint: string;
  readonly webhookAddr: string;
  readonly stop: () => Promise<void>;
  readonly waitUntilStopped: () => Promise<void>;
}

export interface LiveCellSummary {
  readonly cell_type: string;
  readonly rows: number;
  readonly status_counts: Readonly<Record<string, number>>;
  readonly quarantined: number;
  readonly dlq: number;
}

export interface LiveResourceSummary {
  readonly resource_id: string;
  readonly ambiguous: number;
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
  readonly concurrency: string;
  readonly lifecycle: string;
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

export interface DryRunOutcome {
  readonly pre_state: JcsValue | null;
  readonly pre_state_source: "live" | "fixture" | "override";
  readonly pre_status: string | null;
  readonly next_status: string | null;
  readonly effects: readonly Effect[];
  readonly would_deny: readonly DiagnosticCode[];
  readonly state_modified: false;
}

export type FixtureDryRunResult =
  | (DryRunOutcome & { readonly match: true })
  | (DryRunOutcome & {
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
  | { readonly kind: "pending_applies" }
  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject };

export type { JournalRow };
