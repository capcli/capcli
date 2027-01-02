export type JcsPrimitive = string | number | boolean | null;

export type JcsValue = JcsPrimitive | readonly JcsValue[] | { readonly [key: string]: JcsValue };

export type JcsObject = { readonly [key: string]: JcsValue };

export type ExitCode = 0 | 1 | 4 | 5 | 6;

export type DiagnosticDomain = "policy" | "verify" | "store" | "worker" | "io" | "surface" | "apply";

export type DiagnosticCode =
  | "E_PERMIT_INVALID"
  | "E_PERMIT_REVOKED"
  | "E_BUDGET_EXHAUSTED"
  | "E_SCOPE_DENIED"
  | "E_PERMISSION_DENIED"
  | "E_TAINT_REJECTED"
  | "E_CONTRACT_VIOLATION"
  | "E_THRASH_COOLDOWN"
  | "E_HIDDEN_TARGET"
  | "E_FIELD_MASKED"
  | "E_STALE_FENCE"
  | "E_VERIFY_COMPILE"
  | "E_VERIFY_AST"
  | "E_VERIFY_DETERMINISM"
  | "E_VERIFY_VIEW"
  | "E_VERIFY_SCENARIO"
  | "E_VERIFY_RESOURCE"
  | "E_VERIFY_SCOPE"
  | "E_TXN_TIMEOUT"
  | "E_DISK_MARGIN"
  | "E_PREFETCH_OVERFLOW"
  | "E_QUEUE_FULL"
  | "E_SCHEMA_DRIFT"
  | "E_MIRROR_FENCED"
  | "E_MIRROR_IO"
  | "E_CURSOR_EXPIRED"
  | "E_IDENTITY_MISMATCH"
  | "E_WORKER_CRASH"
  | "E_WORKER_TIMEOUT"
  | "E_SANDBOX_UNAVAILABLE"
  | "E_EGRESS_OVERFLOW"
  | "E_SECRET_LEAK"
  | "E_LEASE_RECLAIMED"
  | "E_IO_UPSTREAM"
  | "E_IO_SSRF"
  | "E_IO_RATE_LIMIT"
  | "E_IO_AMBIGUOUS"
  | "E_MISSING_SECRET"
  | "E_BANNED_FLAG"
  | "E_NEEDS_INPUT"
  | "E_CAS_DRIFT"
  | "E_ENV_MISMATCH"
  | "E_APPROVAL_REQUIRED"
  | "E_WAIT_PARKED";

export type Culprit = "engine" | "cell" | "caller";

export interface SourceSpan {
  readonly file: string;
  readonly line: number;
  readonly col: number;
}

export interface DiagnosticDetailFields {
  readonly measured?: number | undefined;
  readonly ceiling?: number | undefined;
  readonly retryable?: boolean | undefined;
  readonly expected?: string | undefined;
  readonly actual?: string | undefined;
}

export interface DiagnosticTraceFields {
  readonly next_command?: string | undefined;
  readonly op_id?: string | undefined;
  readonly retry_after_ms?: number | undefined;
  readonly trace_id?: string | undefined;
}

export interface Diagnostic extends DiagnosticDetailFields, DiagnosticTraceFields {
  readonly code: DiagnosticCode;
  readonly domain: DiagnosticDomain;
  readonly culprit: Culprit;
  readonly span?: SourceSpan | undefined;
  readonly remedy: string;
  readonly fix_hint?: string | undefined;
}

export type SecretLeakConfidence = "high" | "low";

export type Taint = "clean" | "untrusted";

export type Principal = "human" | "agent" | "service";

export type SignalPriority = "CONTROL" | "OPS" | "WORK";

export type SignalStatus = "queued" | "leased" | "committed" | "cancelled" | "cancelled_revoked" | "expired" | "dlq" | "ambiguous";

export type JournalOutcome =
  | "committed"
  | "denied"
  | "cell_fault"
  | "engine_fault"
  | "cancelled"
  | "cancelled_revoked"
  | "dlq"
  | "expired"
  | "ambiguous";

export interface ViewFenceWindow {
  readonly key_cell?: string | undefined;
  readonly after_key?: string | undefined;
  readonly cut_key?: string | undefined;
  readonly fields?: readonly string[] | undefined;
}

export interface ViewFenceSpec {
  readonly view_id: string;
  readonly params: JcsObject;
  readonly expected_result_sha256: string;
  readonly window?: ViewFenceWindow | undefined;
}

export interface SignalPrecondition {
  readonly expected_epoch?: number | undefined;
  readonly view_fence?: ViewFenceSpec | undefined;
}

export interface SignalRecord {
  readonly id: string;
  readonly target: string;
  readonly target_cell: string | null;
  readonly partition_key: string | null;
  readonly payload_ref: string;
  readonly permit_id: string;
  readonly root_id: string;
  readonly scope_key: string;
  readonly corr_id: string;
  readonly causation_id: string | null;
  readonly cancel_key: string | null;
  readonly deliver_at: number;
  readonly idempotency_key: string;
  readonly priority: SignalPriority;
  readonly schema_ver: number;
  readonly precondition: SignalPrecondition | null;
  readonly taint: Taint;
  readonly audit_meta_json: string | null;
}

export interface SendDeliveryFields {
  readonly deliver_at?: number | undefined;
  readonly reply_to?: string | undefined;
  readonly cancel_key?: string | undefined;
  readonly dedup_key?: string | undefined;
  readonly precondition?: SignalPrecondition | undefined;
}

export type Effect =
  | { readonly kind: "Mutate"; readonly mode: "set"; readonly next_state: JcsValue }
  | { readonly kind: "Mutate"; readonly mode: "delete" }
  | ({ readonly kind: "Send"; readonly target: string; readonly payload: JcsValue } & SendDeliveryFields)
  | { readonly kind: "Cancel"; readonly match_kind: "cancel_key" | "corr_id"; readonly match_value: string }
  | { readonly kind: "Io"; readonly resource_id: string; readonly op: string; readonly request: JcsValue; readonly reply_to: string }
  | { readonly kind: "Fail"; readonly terminal_reason: string };

export interface TurnViewData {
  readonly items: readonly JcsObject[];
  readonly result_sha256: string;
  readonly view_id: string;
  readonly params: JcsObject;
  readonly window?: ViewFenceWindow | undefined;
}

export interface TurnContextWire {
  readonly ts: number;
  readonly scope_key: string;
  readonly taint: Taint;
  readonly corr_id: string;
  readonly epoch: number;
  readonly partition_key: string;
  readonly permit_id: string;
  readonly signal_id: string;
}

export interface TurnInputEnvelope {
  readonly state: JcsValue | null;
  readonly message: string;
  readonly payload: JcsValue;
  readonly prefetched_views: Readonly<Record<string, TurnViewData>>;
  readonly ctx: TurnContextWire;
}

export interface TurnOutputEnvelope {
  readonly effects: readonly Effect[];
  readonly logs: readonly string[];
}

export interface UpcastInputEnvelope {
  readonly kind: "state" | "signal";
  readonly from_ver: number;
  readonly to_ver: number;
  readonly message?: string | undefined;
  readonly value: JcsValue;
}

export interface UpcastOutputEnvelope {
  readonly value: JcsValue;
}

export type ParsedSignalTarget =
  | { readonly kind: "cell"; readonly cell_id: string; readonly partition_key?: string | undefined; readonly msg_name: string }
  | { readonly kind: "io"; readonly resource_id: string; readonly op: string }
  | { readonly kind: "topic"; readonly topic: string };

export type ClockFn = () => number;

export type UuidFn = () => string;

export type HashFn = (data: string) => string;

export type HmacFn = (key: string, message: string) => string;

export type LogFn = (event: string, fields: Readonly<Record<string, string | number | boolean>>) => void;

export type LookupResult<T> = { readonly found: true; readonly value: T } | { readonly found: false };

export interface PreconditionDecodeOpts {
  readonly code?: DiagnosticCode | undefined;
  readonly culprit?: Culprit | undefined;
  readonly require_sha64?: boolean | undefined;
}

export type SyncFrameKind = "snapshot" | "delta" | "unchanged" | "plan" | "ambiguous";

export interface SyncFrameShape {
  readonly kind: SyncFrameKind;
  readonly token: string | null;
  readonly text: string;
  readonly json: string;
}

export interface SnapshotFrame extends SyncFrameShape {
  readonly kind: "snapshot";
  readonly token: null;
}

export type TransportOutcome = "OK" | "ERROR" | "CONFLICT" | "GATE_TIMEOUT" | "AMBIGUOUS_COMMIT";

export interface RpcErrorPayload extends Pick<Diagnostic, "trace_id" | "retry_after_ms" | "expected" | "actual" | "op_id"> {
  readonly code: DiagnosticCode | (string & {});
  readonly message: string;
  readonly retryable: boolean;
}

export interface TransportInvocationResult<Frame extends SyncFrameShape = SyncFrameShape> {
  readonly outcome: TransportOutcome;
  readonly exit_code: ExitCode;
  readonly frame?: Frame | undefined;
  readonly render_entities?: readonly JcsObject[] | undefined;
  readonly error?: RpcErrorPayload | undefined;
}

export type CaughtFailure =
  | { readonly kind: "capcli"; readonly diagnostic: Diagnostic; readonly exit_code: ExitCode }
  | { readonly kind: "other"; readonly message: string };

export interface RpcRemoteResult {
  readonly state_modified: boolean;
  readonly data: JcsValue;
}

export interface Semaphore {
  readonly max: number;
  readonly active: number;
  readonly waiting: number;
  readonly run: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly tryAcquire: () => (() => void) | null;
}

export interface DiagnosticOptions extends DiagnosticDetailFields, DiagnosticTraceFields {
  readonly culprit?: Culprit | undefined;
  readonly span?: SourceSpan | undefined;
}

export type DiagnosticInput = { readonly code: DiagnosticCode; readonly remedy: string } & DiagnosticOptions;

export type SchemaPrimitiveKind = "string" | "int" | "number" | "boolean";

export type Int = number & { readonly __capcliIntBrand: "int" };

export type SchemaLiteral = string | number | boolean;

export type SchemaMetaMap = Readonly<Record<string, string | number | boolean>>;

export interface SchemaMeta {
  readonly pii?: boolean | undefined;
  readonly secret?: boolean | undefined;
  readonly volatile?: boolean | undefined;
  readonly noise?: boolean | undefined;
  readonly indexed?: boolean | undefined;
  readonly ref_cell?: string | undefined;
  readonly doc?: string | undefined;
  readonly tags?: SchemaMetaMap | undefined;
}

export type SchemaNode =
  | { readonly kind: "primitive"; readonly primitive: SchemaPrimitiveKind; readonly meta: SchemaMeta }
  | { readonly kind: "enum"; readonly values: readonly [SchemaLiteral, ...SchemaLiteral[]]; readonly meta: SchemaMeta }
  | { readonly kind: "literal"; readonly value: SchemaLiteral; readonly meta: SchemaMeta }
  | { readonly kind: "array"; readonly items: SchemaNode; readonly meta: SchemaMeta }
  | {
      readonly kind: "object";
      readonly properties: Readonly<Record<string, SchemaNode>>;
      readonly required: readonly string[];
      readonly additional_properties: false;
      readonly meta: SchemaMeta;
    }
  | { readonly kind: "optional"; readonly inner: SchemaNode; readonly meta: SchemaMeta }
  | { readonly kind: "nullable"; readonly inner: SchemaNode; readonly meta: SchemaMeta }
  | { readonly kind: "io_reply"; readonly resource: string; readonly op: string; readonly meta: SchemaMeta }
  | { readonly kind: "opaque"; readonly meta: SchemaMeta };

export interface SchemaDef<TOutput = JcsValue> {
  readonly node: SchemaNode;
  readonly _infer?: (() => TOutput) | undefined;
  readonly optional: () => SchemaDef<TOutput | undefined>;
  readonly nullable: () => SchemaDef<TOutput | null>;
  readonly index: () => SchemaDef<TOutput>;
  readonly pii: () => SchemaDef<TOutput>;
  readonly secret: () => SchemaDef<TOutput>;
  readonly volatile: () => SchemaDef<TOutput>;
  readonly noise: () => SchemaDef<TOutput>;
  readonly doc: (text: string) => SchemaDef<TOutput>;
  readonly meta: (key: string, value: string | number | boolean) => SchemaDef<TOutput>;
}

export type InferSchema<TSchema> = TSchema extends SchemaDef<infer TOutput> ? TOutput : never;
