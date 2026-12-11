import type { SystemLimits } from "./system.types";
import type { Diagnostic, DiagnosticCode, DiagnosticDomain, ExitCode } from "./wire.types";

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

export class UnimplementedError extends Error {
  public override readonly name: string;
  public readonly feature: string;

  public constructor(feature: string) {
    super(`unimplemented: ${feature}`);
    this.name = "UnimplementedError";
    this.feature = feature;
  }
}

export const EXIT_CODES = {
  OK: 0,
  POLICY_DENIED: 2,
  STATIC_REFUSAL: 3,
  RUNTIME_FAILURE: 4,
  SECRET_LEAK: 5,
  PARKED_GATE: 6,
} as const;

export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> = {
  E_PERMIT_INVALID: ["policy", 2],
  E_PERMIT_REVOKED: ["policy", 2],
  E_BUDGET_EXHAUSTED: ["policy", 2],
  E_SCOPE_DENIED: ["policy", 2],
  E_TAINT_REJECTED: ["policy", 2],
  E_CONTRACT_VIOLATION: ["policy", 2],
  E_THRASH_COOLDOWN: ["policy", 2],
  E_HIDDEN_TARGET: ["policy", 2],
  E_FIELD_MASKED: ["policy", 2],
  E_STALE_FENCE: ["policy", 2],
  E_VERIFY_COMPILE: ["verify", 2],
  E_VERIFY_AST: ["verify", 2],
  E_VERIFY_DETERMINISM: ["verify", 2],
  E_VERIFY_VIEW: ["verify", 2],
  E_VERIFY_SCENARIO: ["verify", 2],
  E_VERIFY_RESOURCE: ["verify", 2],
  E_VERIFY_SCOPE: ["verify", 2],
  E_TXN_TIMEOUT: ["store", 4],
  E_DISK_MARGIN: ["store", 2],
  E_PREFETCH_OVERFLOW: ["store", 4],
  E_QUEUE_FULL: ["store", 2],
  E_SCHEMA_DRIFT: ["store", 3],
  E_MIRROR_FENCED: ["store", 3],
  E_MIRROR_IO: ["store", 4],
  E_IDENTITY_MISMATCH: ["store", 3],
  E_WORKER_CRASH: ["worker", 4],
  E_WORKER_TIMEOUT: ["worker", 4],
  E_EGRESS_OVERFLOW: ["worker", 4],
  E_SECRET_LEAK: ["worker", 5],
  E_IO_UPSTREAM: ["io", 4],
  E_IO_SSRF: ["io", 4],
  E_IO_RATE_LIMIT: ["io", 4],
  E_IO_AMBIGUOUS: ["io", 4],
  E_MISSING_SECRET: ["io", 6],
  E_BANNED_FLAG: ["surface", 3],
  E_NEEDS_INPUT: ["surface", 6],
  E_CAS_DRIFT: ["apply", 3],
  E_ENV_MISMATCH: ["apply", 3],
  E_APPROVAL_REQUIRED: ["apply", 6],
};

export const UNIVERSAL_FLAGS = [
  "--json",
  "--permit",
  "--scope-key",
  "--intent",
  "--corr",
  "--pick",
  "--out",
  "--dry-run",
  "--confirm",
  "--env",
  "--quiet",
  "--no-color",
  "--help",
] as const;

export const BANNED_FLAGS = ["--force", "--override-budget", "--force-prod", "--verbose"] as const;

export const FROZEN_LIMITS = {
  TIMEOUT_MS: 10_000,
  LEASE_TTL_MS: 30_000,
  MAX_ATTEMPTS: 3,
  MAX_PREFETCH_BYTES: 1_048_576,
  MAX_CALL_EGRESS_BYTES: 5_242_880,
  MAX_UPLOAD_BYTES: 10_485_760,
  BLOB_GC_GRACE_MS: 300_000,
  TOMBSTONE_GRACE_MS: 86_400_000,
  DEDUP_TTL_MS: 604_800_000,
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
  MAX_INDEXES: 8,
  MAX_WEBHOOK_PAYLOAD_BYTES: 1_048_576,
  MAX_JOURNAL_HOT_DAYS: 30,
  MAX_OPENAPI_OPS: 20,
  MAX_VIEW_ROWS: 200,
  MAX_PENDING_APPLIES: 3,
  DEFAULT_WORKERS: 8,
  MIN_WORKERS: 2,
  THRASH_CUTOFF: 5,
  MAX_INTENT_CHARS: 120,
  MIN_FREE_DISK_PCT: 5,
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
  timeout_ms: FROZEN_LIMITS.TIMEOUT_MS,
  lease_ttl_ms: FROZEN_LIMITS.LEASE_TTL_MS,
  max_attempts: FROZEN_LIMITS.MAX_ATTEMPTS,
  max_prefetch_bytes: FROZEN_LIMITS.MAX_PREFETCH_BYTES,
  max_call_egress_bytes: FROZEN_LIMITS.MAX_CALL_EGRESS_BYTES,
  max_indexes: FROZEN_LIMITS.MAX_INDEXES,
  max_webhook_payload_bytes: FROZEN_LIMITS.MAX_WEBHOOK_PAYLOAD_BYTES,
  dedup_ttl_ms: FROZEN_LIMITS.DEDUP_TTL_MS,
  max_pending_applies: FROZEN_LIMITS.MAX_PENDING_APPLIES,
  max_journal_hot_days: FROZEN_LIMITS.MAX_JOURNAL_HOT_DAYS,
};
