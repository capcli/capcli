import type { SystemBlobConfig, SystemLimits } from "./system.types";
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
} from "./wire.types";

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
  const [domain] = DIAGNOSTIC_META[code];
  return { code, domain, culprit, span, remedy, measured, ceiling, next_command: nextCommand };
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

export const EXIT_CODES: { readonly OK: 0; readonly ERROR: 1; readonly CONFLICT: 4; readonly GATE_OR_LEAK: 5; readonly PARKED: 6 } = {
  OK: 0,
  ERROR: 1,
  CONFLICT: 4,
  GATE_OR_LEAK: 5,
  PARKED: 6,
};

export const DIAGNOSTIC_CODE_SECRET_LEAK: DiagnosticCode = "E_SECRET_LEAK";

export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> = {
  E_PERMIT_INVALID: ["policy", 1],
  E_PERMIT_REVOKED: ["policy", 1],
  E_BUDGET_EXHAUSTED: ["policy", 1],
  E_SCOPE_DENIED: ["policy", 4],
  E_PERMISSION_DENIED: ["policy", 1],
  E_TAINT_REJECTED: ["policy", 1],
  E_CONTRACT_VIOLATION: ["policy", 1],
  E_THRASH_COOLDOWN: ["policy", 1],
  E_HIDDEN_TARGET: ["policy", 4],
  E_FIELD_MASKED: ["policy", 4],
  E_STALE_FENCE: ["policy", 4],
  E_VERIFY_COMPILE: ["verify", 1],
  E_VERIFY_AST: ["verify", 1],
  E_VERIFY_DETERMINISM: ["verify", 1],
  E_VERIFY_VIEW: ["verify", 1],
  E_VERIFY_SCENARIO: ["verify", 1],
  E_VERIFY_RESOURCE: ["verify", 1],
  E_VERIFY_SCOPE: ["verify", 1],
  E_TXN_TIMEOUT: ["store", 1],
  E_DISK_MARGIN: ["store", 1],
  E_PREFETCH_OVERFLOW: ["store", 1],
  E_QUEUE_FULL: ["store", 1],
  E_SCHEMA_DRIFT: ["store", 1],
  E_MIRROR_FENCED: ["store", 1],
  E_MIRROR_IO: ["store", 1],
  E_IDENTITY_MISMATCH: ["store", 1],
  E_WORKER_CRASH: ["worker", 1],
  E_WORKER_TIMEOUT: ["worker", 5],
  E_EGRESS_OVERFLOW: ["worker", 1],
  E_SECRET_LEAK: ["worker", 5],
  E_IO_UPSTREAM: ["io", 1],
  E_IO_SSRF: ["io", 1],
  E_IO_RATE_LIMIT: ["io", 1],
  E_IO_AMBIGUOUS: ["io", 6],
  E_MISSING_SECRET: ["io", 6],
  E_BANNED_FLAG: ["surface", 1],
  E_NEEDS_INPUT: ["surface", 6],
  E_CAS_DRIFT: ["apply", 4],
  E_ENV_MISMATCH: ["apply", 1],
  E_APPROVAL_REQUIRED: ["apply", 6],
};

export const FROZEN_LIMITS = {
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
} as const;

export const TOKEN_CAGE = {
  L1_STATUS_TOKENS: 200,
  L1_STATUS_BYTES: 800,
  L2_CAPS_TOKENS: 150,
  L2_CAPS_BYTES: 600,
  L2_ENTRY_TOKENS: 30,
  L3_LEAF_TOKENS: 500,
  L3_LEAF_BYTES: 2_000,
  ENVELOPE_MAX_BYTES: 16_384,
} as const;

export const DEFAULT_SYSTEM_LIMITS: SystemLimits = {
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
};

export const DEFAULT_SYSTEM_BLOBS: SystemBlobConfig = {
  max_upload_bytes: 10_485_760,
  allowed_mime: ["application/pdf", "application/json"],
  strict_blob_isolation: true,
};

export const JOURNAL_OUTCOMES: readonly JournalOutcome[] = [
  "committed",
  "denied",
  "cell_fault",
  "engine_fault",
  "cancelled",
  "cancelled_revoked",
  "dlq",
  "expired",
  "ambiguous",
];

export function parseCellRef(cellRef: string): { readonly cellId: string; readonly partitionKey?: string | undefined } {
  const colon = cellRef.indexOf(":");
  const cellId = colon === -1 ? cellRef : cellRef.slice(0, colon);
  const partitionKey = colon === -1 ? undefined : cellRef.slice(colon + 1);
  if (cellId.length === 0 || (colon !== -1 && (partitionKey?.length ?? 0) === 0)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid cell reference ${cellRef}`);
  }
  return partitionKey !== undefined ? { cellId, partitionKey } : { cellId };
}

export function parseSignalTarget(target: string): ParsedSignalTarget {
  if (target.startsWith("io.")) {
    const parts = target.split(".");
    const resourceId = parts[1] ?? "";
    const op = parts[2] ?? "";
    if (parts.length !== 3 || resourceId.length === 0 || op.length === 0) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid io target ${target}`);
    }
    return { kind: "io", cellId: "", msgName: op, resourceId, op };
  }
  if (target.startsWith("topic.")) {
    if (target.length <= 6) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid topic target ${target}`);
    return { kind: "topic", cellId: "", msgName: target.slice(6) };
  }
  const dot = target.lastIndexOf(".");
  if (dot <= 0 || dot === target.length - 1) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid emit target ${target}`);
  const ref = parseCellRef(target.slice(0, dot));
  return { kind: "cell", ...ref, msgName: target.slice(dot + 1) };
}

export function parseTargetPrefix(target: string): ParsedSignalTarget {
  if (target.startsWith("io.") || target.startsWith("topic.")) return parseSignalTarget(target);
  const dot = target.lastIndexOf(".");
  if (dot > 0 && dot < target.length - 1) return parseSignalTarget(target);
  return { kind: "cell", ...parseCellRef(target), msgName: "" };
}

export function extractPartitionBy(concurrency: string): string | null {
  return /^partitioned(?::|\s+(?:by\s+)?|\()([a-zA-Z0-9_]+)\)?$/.exec(concurrency)?.[1] ?? null;
}

export function getDiagnosticExitCode(code: DiagnosticCode): ExitCode {
  return DIAGNOSTIC_META[code][1];
}

export function createNoActiveBundleError(context: string): CapcliDomainError {
  return createCapcliError("E_NEEDS_INPUT", `no active bundle for ${context}; run capcli verify && capcli apply`, "caller");
}

export function assertSafeRelativePath(rawPath: string): string {
  if (rawPath.includes("\0") || rawPath.includes("\\") || rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe relative path ${rawPath}`, "caller");
  }
  const clean = rawPath.replace(/^\.\//, "");
  if (clean.length === 0 || clean.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid relative path ${rawPath}`, "caller");
  }
  return clean;
}

export function stripBearerPrefix(header: string | undefined): string | undefined {
  return header === undefined ? undefined : header.replace(/^Bearer\s+/, "");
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

export function extractPartitionKeyFromPayload(concurrency: string, payload: JcsObject): string | undefined {
  const partCol = extractPartitionBy(concurrency);
  if (partCol === null) return undefined;
  const val = payload[partCol];
  if (typeof val === "string" && val.length > 0) return val;
  return typeof val === "number" && Number.isFinite(val) ? String(val) : undefined;
}
