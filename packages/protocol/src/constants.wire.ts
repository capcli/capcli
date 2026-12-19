import type { CellConcurrency } from "./cell.types.js";
import type { SystemBlobConfig, SystemLimits } from "./system.types.js";
import type {
  Culprit,
  Diagnostic,
  DiagnosticCode,
  DiagnosticDomain,
  ExitCode,
  JcsObject,
  JournalOutcome,
  ParsedSignalTarget,
  SourceSpan,
} from "./wire.types.js";

const ID_RE = /^[A-Za-z0-9_-]+$/;
const TOPIC_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const KEY_RE = /^[^\s\x00-\x1f\x7f]+$/;
const CTRL_RE = /[\x00-\x1f\x7f]/;
const frozen = <const T extends object>(value: T): Readonly<T> => Object.freeze(value);
const meta = (domain: DiagnosticDomain, exitCode: ExitCode): readonly [DiagnosticDomain, ExitCode] => Object.freeze([domain, exitCode]);

export class CapcliDomainError extends Error {
  public override readonly name: string;
  public readonly diagnostic: Diagnostic;
  public readonly exitCode: ExitCode;

  public constructor(name: string, exitCode: ExitCode, diagnostic: Diagnostic, message?: string) {
    super(message ?? diagnostic.remedy);
    this.name = name;
    this.exitCode = exitCode;
    this.diagnostic = diagnostic;
  }
}

export function createDiagnostic(
  code: DiagnosticCode,
  remedy: string,
  culprit: Culprit = "caller",
  measured?: number,
  ceiling?: number,
  nextCommand?: string,
  span?: SourceSpan,
): Diagnostic {
  return Object.freeze({
    code,
    domain: DIAGNOSTIC_META[code][0],
    culprit,
    remedy,
    ...(span !== undefined ? { span: Object.freeze({ ...span }) } : {}),
    ...(measured !== undefined ? { measured } : {}),
    ...(ceiling !== undefined ? { ceiling } : {}),
    ...(nextCommand !== undefined ? { next_command: nextCommand } : {}),
  });
}

export function createCapcliError(
  code: DiagnosticCode,
  remedy: string,
  culprit: Culprit = "caller",
  measured?: number,
  ceiling?: number,
  nextCommand?: string,
  span?: SourceSpan,
): CapcliDomainError {
  const [, exitCode] = DIAGNOSTIC_META[code];
  return new CapcliDomainError(
    "CapcliDomainError",
    exitCode,
    createDiagnostic(code, remedy, culprit, measured, ceiling, nextCommand, span),
  );
}

export class UnimplementedError extends Error {
  public override readonly name: string;
  public readonly feature: string;

  public constructor(feature: string) {
    super(`unimplemented: ${feature}`);
    this.name = "UnimplementedError";
    this.feature = feature;
  }
}

export const EXIT_CODES: { readonly OK: 0; readonly ERROR: 1; readonly CONFLICT: 4; readonly GATE_OR_LEAK: 5; readonly PARKED: 6 } = frozen(
  {
    OK: 0,
    ERROR: 1,
    CONFLICT: 4,
    GATE_OR_LEAK: 5,
    PARKED: 6,
  },
);

export const DIAGNOSTIC_CODE_SECRET_LEAK: DiagnosticCode = "E_SECRET_LEAK";

export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> = Object.freeze({
  E_PERMIT_INVALID: meta("policy", EXIT_CODES.ERROR),
  E_PERMIT_REVOKED: meta("policy", EXIT_CODES.ERROR),
  E_BUDGET_EXHAUSTED: meta("policy", EXIT_CODES.ERROR),
  E_SCOPE_DENIED: meta("policy", EXIT_CODES.CONFLICT),
  E_PERMISSION_DENIED: meta("policy", EXIT_CODES.ERROR),
  E_TAINT_REJECTED: meta("policy", EXIT_CODES.ERROR),
  E_CONTRACT_VIOLATION: meta("policy", EXIT_CODES.ERROR),
  E_THRASH_COOLDOWN: meta("policy", EXIT_CODES.ERROR),
  E_HIDDEN_TARGET: meta("policy", EXIT_CODES.CONFLICT),
  E_FIELD_MASKED: meta("policy", EXIT_CODES.CONFLICT),
  E_STALE_FENCE: meta("policy", EXIT_CODES.CONFLICT),
  E_VERIFY_COMPILE: meta("verify", EXIT_CODES.ERROR),
  E_VERIFY_AST: meta("verify", EXIT_CODES.ERROR),
  E_VERIFY_DETERMINISM: meta("verify", EXIT_CODES.ERROR),
  E_VERIFY_VIEW: meta("verify", EXIT_CODES.ERROR),
  E_VERIFY_SCENARIO: meta("verify", EXIT_CODES.ERROR),
  E_VERIFY_RESOURCE: meta("verify", EXIT_CODES.ERROR),
  E_VERIFY_SCOPE: meta("verify", EXIT_CODES.ERROR),
  E_TXN_TIMEOUT: meta("store", EXIT_CODES.ERROR),
  E_DISK_MARGIN: meta("store", EXIT_CODES.ERROR),
  E_PREFETCH_OVERFLOW: meta("store", EXIT_CODES.ERROR),
  E_QUEUE_FULL: meta("store", EXIT_CODES.ERROR),
  E_SCHEMA_DRIFT: meta("store", EXIT_CODES.ERROR),
  E_MIRROR_FENCED: meta("store", EXIT_CODES.ERROR),
  E_MIRROR_IO: meta("store", EXIT_CODES.ERROR),
  E_IDENTITY_MISMATCH: meta("store", EXIT_CODES.ERROR),
  E_WORKER_CRASH: meta("worker", EXIT_CODES.ERROR),
  E_WORKER_TIMEOUT: meta("worker", EXIT_CODES.GATE_OR_LEAK),
  E_EGRESS_OVERFLOW: meta("worker", EXIT_CODES.ERROR),
  E_SECRET_LEAK: meta("worker", EXIT_CODES.GATE_OR_LEAK),
  E_IO_UPSTREAM: meta("io", EXIT_CODES.ERROR),
  E_IO_SSRF: meta("io", EXIT_CODES.ERROR),
  E_IO_RATE_LIMIT: meta("io", EXIT_CODES.ERROR),
  E_IO_AMBIGUOUS: meta("io", EXIT_CODES.PARKED),
  E_MISSING_SECRET: meta("io", EXIT_CODES.PARKED),
  E_BANNED_FLAG: meta("surface", EXIT_CODES.ERROR),
  E_NEEDS_INPUT: meta("surface", EXIT_CODES.PARKED),
  E_CAS_DRIFT: meta("apply", EXIT_CODES.CONFLICT),
  E_ENV_MISMATCH: meta("apply", EXIT_CODES.ERROR),
  E_APPROVAL_REQUIRED: meta("apply", EXIT_CODES.PARKED),
});

export const FROZEN_LIMITS: Readonly<{
  DB_SCHEMA_VERSION: 1;
  MAX_UPCAST_EGRESS_BYTES: number;
  MAX_RPC_BYTES: number;
  RPC_TIMEOUT_MS: number;
  BLOB_GC_GRACE_MS: number;
  TOMBSTONE_GRACE_MS: number;
  TXN_CEILING_MS: number;
  WAL_CHECKPOINT_TARGET_BYTES: number;
  DLQ_MAX_ITEMS: number;
  DLQ_MAX_AGE_MS: number;
  MAX_CELL_MESSAGES: number;
  MAX_HANDLER_COMPLEXITY: number;
  MAX_WORKER_BUNDLE_BYTES: number;
  MAX_LIB_FILE_LOC: number;
  MAX_LIB_TOTAL_LOC: number;
  MAX_CELL_RIGHTS: number;
  MAX_OPENAPI_OPS: number;
  MAX_VIEW_ROWS: number;
  DEFAULT_WORKERS: number;
  MIN_WORKERS: number;
  THRASH_CUTOFF: number;
  MAX_INTENT_CHARS: number;
  MIN_FREE_DISK_PCT: number;
  MAX_SKILL_LINES: number;
  DISPATCH_INTERVAL_MS: number;
  MIRROR_HEARTBEAT_MS: number;
  TTY_LINE_WIDTH: number;
  PROTOCOL_VERSION: 1;
  MAX_SYNC_BASELINES: number;
  DEFAULT_WEBHOOK_ADDR: string;
  MAX_CELL_SUMMARY_CHARS: number;
  MAX_SESSION_ID_CHARS: number;
  DEFAULT_INSPECT_TURNS_LIMIT: number;
  MAX_RELATIVE_PATH_CHARS: number;
}> = frozen({
  DB_SCHEMA_VERSION: 1,
  MAX_UPCAST_EGRESS_BYTES: 1_048_576,
  MAX_RPC_BYTES: 16_777_216,
  RPC_TIMEOUT_MS: 30_000,
  BLOB_GC_GRACE_MS: 300_000,
  TOMBSTONE_GRACE_MS: 86_400_000,
  TXN_CEILING_MS: 50,
  WAL_CHECKPOINT_TARGET_BYTES: 104_857_600,
  DLQ_MAX_ITEMS: 1_000,
  DLQ_MAX_AGE_MS: 2_592_000_000,
  MAX_CELL_MESSAGES: 10,
  MAX_HANDLER_COMPLEXITY: 10,
  MAX_WORKER_BUNDLE_BYTES: 32_768,
  MAX_LIB_FILE_LOC: 300,
  MAX_LIB_TOTAL_LOC: 1_500,
  MAX_CELL_RIGHTS: 12,
  MAX_OPENAPI_OPS: 20,
  MAX_VIEW_ROWS: 200,
  DEFAULT_WORKERS: 8,
  MIN_WORKERS: 2,
  THRASH_CUTOFF: 5,
  MAX_INTENT_CHARS: 120,
  MIN_FREE_DISK_PCT: 5,
  MAX_SKILL_LINES: 30,
  DISPATCH_INTERVAL_MS: 100,
  MIRROR_HEARTBEAT_MS: 5_000,
  TTY_LINE_WIDTH: 120,
  PROTOCOL_VERSION: 1,
  MAX_SYNC_BASELINES: 8,
  DEFAULT_WEBHOOK_ADDR: "127.0.0.1:8080",
  MAX_CELL_SUMMARY_CHARS: 60,
  MAX_SESSION_ID_CHARS: 64,
  DEFAULT_INSPECT_TURNS_LIMIT: 20,
  MAX_RELATIVE_PATH_CHARS: 1_024,
});

export const TOKEN_CAGE: Readonly<{
  L1_STATUS_TOKENS: number;
  L1_STATUS_BYTES: number;
  L2_CAPS_TOKENS: number;
  L2_CAPS_BYTES: number;
  L2_ENTRY_TOKENS: number;
  L3_LEAF_TOKENS: number;
  L3_LEAF_BYTES: number;
  ENVELOPE_MAX_BYTES: number;
}> = frozen({
  L1_STATUS_TOKENS: 200,
  L1_STATUS_BYTES: 800,
  L2_CAPS_TOKENS: 150,
  L2_CAPS_BYTES: 600,
  L2_ENTRY_TOKENS: 30,
  L3_LEAF_TOKENS: 500,
  L3_LEAF_BYTES: 2_000,
  ENVELOPE_MAX_BYTES: 16_384,
});

export const DEFAULT_SYSTEM_LIMITS: SystemLimits = Object.freeze({
  timeout_ms: 10_000,
  lease_ttl_ms: 30_000,
  max_attempts: 3,
  max_prefetch_bytes: 1_048_576,
  max_call_egress_bytes: 5_242_880,
  max_indexes: 8,
  max_webhook_payload_bytes: 1_048_576,
  dedup_ttl_ms: 604_800_000,
  max_pending_applies: 3,
  max_journal_hot_days: 30,
});

export const DEFAULT_SYSTEM_BLOBS: SystemBlobConfig = Object.freeze({
  max_upload_bytes: 10_485_760,
  allowed_mime: Object.freeze(["application/pdf", "application/json"]),
  strict_blob_isolation: true,
});

export const JOURNAL_OUTCOMES: readonly JournalOutcome[] = Object.freeze([
  "committed",
  "denied",
  "cell_fault",
  "engine_fault",
  "cancelled",
  "cancelled_revoked",
  "dlq",
  "expired",
  "ambiguous",
]);

export function parseCellRef(cellRef: string): { readonly cellId: string; readonly partitionKey?: string | undefined } {
  const colon = cellRef.indexOf(":");
  const cellId = colon === -1 ? cellRef : cellRef.slice(0, colon);
  const partitionKey = colon === -1 ? undefined : cellRef.slice(colon + 1);
  if (!ID_RE.test(cellId) || (partitionKey !== undefined && !KEY_RE.test(partitionKey))) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid cell reference ${JSON.stringify(cellRef)}`);
  }
  return partitionKey !== undefined ? { cellId, partitionKey } : { cellId };
}

export function parseSignalTarget(target: string): ParsedSignalTarget {
  if (target.startsWith("io.")) {
    const parts = target.split(".");
    const [, resourceId = "", op = ""] = parts;
    if (parts.length !== 3 || !ID_RE.test(resourceId) || !ID_RE.test(op)) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid io target ${JSON.stringify(target)}`);
    }
    return { kind: "io", resourceId, op };
  }
  if (target.startsWith("topic.")) {
    const topic = target.slice(6);
    if (!TOPIC_RE.test(topic)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid topic target ${JSON.stringify(target)}`);
    return { kind: "topic", topic };
  }
  const dot = target.lastIndexOf(".");
  const msgName = dot > 0 ? target.slice(dot + 1) : "";
  if (dot <= 0 || !ID_RE.test(msgName)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid emit target ${JSON.stringify(target)}`);
  return { kind: "cell", ...parseCellRef(target.slice(0, dot)), msgName };
}

export function parseTargetPrefix(target: string): ParsedSignalTarget {
  if (target.startsWith("io.") || target.startsWith("topic.")) return parseSignalTarget(target);
  const dot = target.lastIndexOf(".");
  return dot > 0 && dot < target.length - 1 ? parseSignalTarget(target) : { kind: "cell", ...parseCellRef(target), msgName: "" };
}

export const getDiagnosticExitCode = (code: DiagnosticCode): ExitCode => DIAGNOSTIC_META[code][1];

export const createNoActiveBundleError = (context: string): CapcliDomainError =>
  createCapcliError("E_NEEDS_INPUT", `no active bundle for ${context}; run capcli verify && capcli apply`, "caller");

export function assertSafeRelativePath(rawPath: string): string {
  if (
    CTRL_RE.test(rawPath) ||
    rawPath.includes("\\") ||
    rawPath.startsWith("/") ||
    /^[a-zA-Z]:/.test(rawPath) ||
    rawPath.length > FROZEN_LIMITS.MAX_RELATIVE_PATH_CHARS
  ) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe relative path ${JSON.stringify(rawPath)}`, "caller");
  }
  const clean = rawPath.replace(/^(?:\.\/)+/, "");
  if (clean.length === 0 || clean.split("/").some((seg) => seg === "" || seg === "." || seg === ".." || seg !== seg.trim())) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid relative path ${JSON.stringify(rawPath)}`, "caller");
  }
  return clean;
}

export function stripBearerPrefix(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  if (CTRL_RE.test(header)) throw createCapcliError("E_PERMIT_INVALID", "invalid authorization header");
  const trimmed = header.trim();
  if (trimmed.length === 0) return undefined;
  const match = /^([A-Za-z][A-Za-z0-9!#$&^_.+-]*)(?:\s+(.*))?$/.exec(trimmed);
  if (match === null) return trimmed;
  const [, scheme = "", rest] = match;
  if (scheme.toLowerCase() === "bearer") {
    if (rest === undefined || rest.length === 0 || /\s/.test(rest))
      throw createCapcliError("E_PERMIT_INVALID", "invalid bearer authorization header");
    return rest;
  }
  if (rest !== undefined) throw createCapcliError("E_PERMIT_INVALID", `unsupported authorization scheme ${JSON.stringify(scheme)}`);
  return trimmed;
}

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function extractPartitionKeyFromPayload(concurrency: CellConcurrency, payload: JcsObject): string | undefined {
  if (concurrency.mode !== "partitioned" || !Object.hasOwn(payload, concurrency.partition_by)) return undefined;
  const val = payload[concurrency.partition_by];
  if (typeof val === "string" && KEY_RE.test(val)) return val;
  return typeof val === "number" && Number.isFinite(val) && !Object.is(val, -0) ? String(val) : undefined;
}
