import type { CellConcurrency, ExpectedEffectSpec } from "./engine.types.js";
import type { LiveCellSummary, ObservedTransition, SimulateTurnResult } from "./engine.types.js";
import type { ServerHealth } from "./ipc.types.js";
import type { QueuedApplyRow, VerifyOptions, VerifyReport } from "./protocol.types.js";
import type { OutputFormat, RegistryCellEntry, RuntimeEnv, VaultRef } from "./system.types.js";
import type { DiagnosticCode, Effect, ExitCode, JcsObject, JcsValue, JournalOutcome, TransportInvocationResult } from "./wire.types.js";
import type { Principal, SyncFrameShape, Taint } from "./wire.types.js";

export interface CapsCoverage {
  readonly covered: number;
  readonly total: number;
}

export interface CapsCellEntry extends Omit<LiveCellSummary, "cell_type"> {
  readonly id: string;
  readonly schema_ver: number;
  readonly summary: string;
  readonly retired: boolean;
  readonly can_invoke: CapsCoverage;
  readonly in_slice?: boolean | undefined;
}

export interface CapsResourceEntry {
  readonly id: string;
  readonly ops_count: number;
  readonly ambiguous: number;
}

export type ServerProjection = {
  readonly [K in "id" | "status" | "lag_commit_seq" | "quarantined_count" | "degraded"]-?: NonNullable<ServerHealth[K]>;
} & {
  readonly last_exit_code?: number | undefined;
  readonly last_crash_at?: number | undefined;
  readonly health_error?: string | undefined;
};

export interface CapsModuleEntry {
  readonly id: string;
  readonly cells_total: number;
  readonly exported_cells: number;
  readonly quarantined: number;
  readonly dlq: number;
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
  readonly servers: readonly ServerProjection[];
  readonly modules?: readonly CapsModuleEntry[] | undefined;
  readonly module_filter?: string | undefined;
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

export interface VerbFailure {
  readonly code: DiagnosticCode;
  readonly exit_code: ExitCode;
  readonly remedy: string;
  readonly next_command?: string | undefined;
  readonly retryable?: boolean | undefined;
}

interface VerbResultBase<SyncFrame extends SyncFrameShape> {
  readonly verb: CapcliVerb;
  readonly state_modified: boolean;
  readonly data: JcsObject;
  readonly presentation?: SurfacePresentation | undefined;
  readonly render_entities?: readonly JcsObject[] | undefined;
  readonly sync_frame?: SyncFrame | undefined;
  readonly client_files?: Readonly<Record<string, string>> | undefined;
  readonly next_command: string;
}

export type VerbResult<SyncFrame extends SyncFrameShape = SyncFrameShape> =
  | (VerbResultBase<SyncFrame> & { readonly ok: true; readonly failure?: undefined })
  | (VerbResultBase<SyncFrame> & { readonly ok: false; readonly failure: VerbFailure });

export type CapcliLifecycleVerb = "init" | "up" | "down";

export type CapcliTransportVerb = "status" | "inspect" | "query" | "emit" | "verify" | "apply" | "permit" | "data";

export type CapcliVerb = CapcliLifecycleVerb | CapcliTransportVerb | "mcp";

export type DefaultViewId = "subsequences" | "inbox" | "dlq" | "quarantined" | "ambiguous" | "pending_applies" | "cell_state" | "turns";

export type ScaffoldTargetKind = "cell" | "scenario" | "fixture" | "mock";

export type PermitSubcommand = "list" | "inspect" | "grant" | "revoke" | "secret-set" | "secret-reload" | "approve";

export type DataSubcommand = "backup" | "restore" | "blob-put" | "blob-get" | "repair" | "reconcile-io";

export type CliFlagValueKind = "string" | "boolean" | "number" | "string_list";

export type CliFlagValueRule =
  | "scope_key"
  | "corr_id"
  | "pick_path"
  | "session_label"
  | "cell_id"
  | "mime_type"
  | "within_duration"
  | "mirror_uri"
  | "rpc_addr"
  | "idempotency_key"
  | "id_token"
  | "sync_token"
  | "sync_have"
  | "after_cursor"
  | "fields_list"
  | "module_id";

export interface CliFlagSpec {
  readonly cli_flag: string;
  readonly wire_key: string;
  readonly kind: CliFlagValueKind;
  readonly description: string;
  readonly verbs: readonly CapcliVerb[] | "universal";
  readonly universal_verbs?: readonly CapcliVerb[] | undefined;
  readonly header_key?: string | undefined;
  readonly enum_values?: readonly string[] | undefined;
  readonly integer?: true | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly value_hint?: string | undefined;
  readonly value_rule?: CliFlagValueRule | undefined;
  readonly value_rule_hint?: string | undefined;
  readonly cli_only?: true | undefined;
  readonly wire_only?: true | undefined;
  readonly global_value?: true | undefined;
}

export interface CliCommandSpec {
  readonly verb: CapcliVerb;
  readonly kind: "query" | "mutate" | "lifecycle" | "mcp";
  readonly description: string;
  readonly positional_keys: readonly string[];
  readonly required_wire_keys: readonly string[];
}

export interface TransportCapabilities {
  readonly baseline: boolean;
  readonly merkle: boolean;
  readonly wal: boolean;
  readonly gate: boolean;
}

export interface CliJsonSchema {
  readonly $schema?: string | undefined;
  readonly type?: string | undefined;
  readonly enum?: readonly JcsValue[] | undefined;
  readonly description?: string | undefined;
  readonly items?: CliJsonSchema | undefined;
  readonly properties?: Readonly<Record<string, CliJsonSchema>> | undefined;
  readonly required?: readonly string[] | undefined;
  readonly additionalProperties?: boolean | CliJsonSchema | undefined;
}

export interface TransportApp<TInput, TProgress = never> {
  readonly name: string;
  readonly version: number;
  readonly capabilities: TransportCapabilities;
  readonly commands: readonly TransportCommandSpec[];
  invoke(input: TInput, onProgress?: (event: TProgress) => void): Promise<TransportInvocationResult>;
}

export interface TransportCommandSpec {
  readonly name: string;
  readonly kind: "query" | "mutate";
  readonly description?: string | undefined;
  readonly input_schema: CliJsonSchema & { readonly type: "object"; readonly properties: Readonly<Record<string, CliJsonSchema>> };
  readonly require_op_id: boolean;
  readonly arg_keys: readonly string[];
}

export interface SharedCommandOptions {
  readonly env?: RuntimeEnv | undefined;
  readonly permit?: string | undefined;
  readonly scope_key?: string | undefined;
  readonly intent?: string | undefined;
  readonly corr?: string | undefined;
  readonly pick?: string | undefined;
  readonly out?: string | undefined;
  readonly dry_run?: boolean | undefined;
  readonly confirm?: boolean | undefined;
  readonly quiet?: boolean | undefined;
  readonly no_color?: boolean | undefined;
  readonly help?: boolean | undefined;
  readonly session?: string | undefined;
}

export interface InitCommandOptions extends SharedCommandOptions {
  readonly slice?: string | undefined;
  readonly seed?: boolean | undefined;
  readonly mirror?: string | undefined;
  readonly refresh_surface?: boolean | undefined;
  readonly from_corr?: string | undefined;
  readonly to_kind?: ScaffoldTargetKind | undefined;
  readonly openapi?: string | undefined;
  readonly ops?: readonly string[] | undefined;
  readonly fetch?: boolean | undefined;
  readonly rpc_addr?: string | undefined;
  readonly profile?: string | undefined;
  readonly template?: string | undefined;
}

export interface UpCommandOptions extends SharedCommandOptions {
  readonly mirror?: string | undefined;
  readonly recovery?: boolean | undefined;
  readonly webhook_addr?: string | undefined;
  readonly rpc_addr?: string | undefined;
}

export interface DownCommandOptions extends SharedCommandOptions {
  readonly mirror?: string | undefined;
}

export interface McpCommandOptions extends SharedCommandOptions {
  readonly mcp_addr?: string | undefined;
}

export interface StatusCommandOptions extends SharedCommandOptions {
  readonly module?: string | undefined;
  readonly slice?: string | undefined;
  readonly attention?: boolean | undefined;
  readonly caps?: boolean | undefined;
  readonly drift?: boolean | undefined;
  readonly receipt?: boolean | undefined;
  readonly watch?: boolean | undefined;
}

export type InspectCommandOptions = SharedCommandOptions & {
  readonly for_permit?: string | undefined;
  readonly turns?: boolean | undefined;
  readonly within?: string | undefined;
  readonly outcome?: JournalOutcome | undefined;
  readonly limit?: number | undefined;
};

export interface EmitCommandOptions extends SharedCommandOptions {
  readonly target?: string | undefined;
  readonly expected_epoch?: number | undefined;
  readonly dedup_key?: string | undefined;
  readonly wait?: boolean | undefined;
  readonly replay_dlq?: string | undefined;
  readonly fixture?: string | undefined;
  readonly state?: string | undefined;
}

export type VerifyCommandOptions = SharedCommandOptions &
  Pick<VerifyOptions, "slice" | "fast" | "contracts_only" | "infer_rights"> & {
    readonly no_surface?: boolean | undefined;
    readonly bundle_out?: string | undefined;
  };

export interface ApplyCommandOptions extends SharedCommandOptions {
  readonly stage?: boolean | undefined;
  readonly approve?: string | undefined;
  readonly reject?: string | undefined;
}

export interface PermitCommandOptions extends SharedCommandOptions {
  readonly principal?: Principal | undefined;
  readonly taint?: Taint | undefined;
  readonly rights?: readonly string[] | undefined;
  readonly turn_budget?: number | undefined;
  readonly webhook?: string | undefined;
  readonly note?: string | undefined;
  readonly wait?: boolean | undefined;
  readonly dedup_key?: string | undefined;
  readonly secret_value?: string | undefined;
}

export interface DataCommandOptions extends SharedCommandOptions {
  readonly mime?: string | undefined;
  readonly drop_poison?: boolean | undefined;
  readonly resolution?: "ok" | "fail" | undefined;
  readonly payload?: string | undefined;
}

export type ParsedCommand =
  | { readonly verb: "init"; readonly positional: readonly string[]; readonly options: InitCommandOptions }
  | { readonly verb: "up"; readonly positional: readonly string[]; readonly options: UpCommandOptions }
  | { readonly verb: "down"; readonly positional: readonly string[]; readonly options: DownCommandOptions }
  | { readonly verb: "mcp"; readonly positional: readonly string[]; readonly options: McpCommandOptions }
  | { readonly verb: "status"; readonly positional: readonly string[]; readonly options: StatusCommandOptions }
  | { readonly verb: "inspect"; readonly positional: readonly string[]; readonly options: InspectCommandOptions }
  | { readonly verb: "query"; readonly positional: readonly string[]; readonly options: SharedCommandOptions }
  | { readonly verb: "emit"; readonly positional: readonly string[]; readonly options: EmitCommandOptions }
  | { readonly verb: "verify"; readonly positional: readonly string[]; readonly options: VerifyCommandOptions }
  | { readonly verb: "apply"; readonly positional: readonly string[]; readonly options: ApplyCommandOptions }
  | { readonly verb: "permit"; readonly positional: readonly string[]; readonly options: PermitCommandOptions }
  | { readonly verb: "data"; readonly positional: readonly string[]; readonly options: DataCommandOptions };

export type CommandOptions = ParsedCommand["options"];

interface CliComboRuleBase {
  readonly message: string;
  readonly usage?: string | undefined;
}

export type CliComboRule =
  | (CliComboRuleBase & { readonly kind: "forbid_together"; readonly keys: readonly string[] })
  | (CliComboRuleBase & { readonly kind: "forbid_any_with"; readonly key: string; readonly others: readonly string[] })
  | (CliComboRuleBase & { readonly kind: "requires_any"; readonly key: string; readonly requires: readonly string[] })
  | (CliComboRuleBase & { readonly kind: "forbid_positional_with_keys"; readonly keys: readonly string[] })
  | (CliComboRuleBase & { readonly kind: "forbid_payload_positional_with"; readonly key: string });

export type CliContextRule = readonly [readonly string[], readonly string[]];

export interface CliSubcommandRules {
  readonly subs: readonly string[];
  readonly no_arg: readonly string[];
  readonly optional_arg: readonly string[];
  readonly context: readonly CliContextRule[];
}

export interface AxisFlagFields {
  readonly format?: OutputFormat | undefined;
  readonly since?: string | undefined;
  readonly have?: string | undefined;
  readonly repair?: string | undefined;
  readonly fields?: readonly string[] | undefined;
  readonly budget?: number | undefined;
  readonly after?: string | undefined;
  readonly if_state?: string | undefined;
}
