import { contractFail, createCapcliError, frozen } from "./diagnostics.core.js";
import type { CellStatus } from "./engine.types.js";
import type { IoOutboxStatus } from "./engine.types.js";
import type { QueuedApplyStatus } from "./protocol.types.js";
import type { EndpointRef, HttpAuthType, HttpMethod, IoDeliveryMode, VaultRef, WebhookScheme } from "./system.types.js";
import type { ChangeClass, InitProfileName, JournalArchiveMode, OutputFormat, RuntimeEnv, SimMode } from "./system.types.js";
import type { SystemBlobConfig, SystemLimits, TopologyMode } from "./system.types.js";
import type { Culprit, JournalOutcome, Principal, SignalPriority, SignalStatus } from "./wire.types.js";

export const DAY_MS = 86_400_000 as const;

export const CAPCLI_VERSION = "1.0.0" as const;
export const SKILL_MD_FILE = "SKILL.md" as const;
export const WEBHOOK_ALLOW_PLAINTEXT_ENV = "CAPCLI_WEBHOOK_ALLOW_PLAINTEXT_NONLOOPBACK" as const;

export const FROZEN_LIMITS = {
  MAX_UPCAST_EGRESS_BYTES: 1_048_576,
  MAX_RPC_BYTES: 16_777_216,
  RPC_TIMEOUT_MS: 30_000,
  RPC_CONNECT_TIMEOUT_MS: 5_000,
  BLOB_GC_GRACE_MS: 300_000,
  TOMBSTONE_GRACE_MS: 86_400_000,
  TXN_CEILING_MS: 50,
  WAL_CHECKPOINT_TARGET_BYTES: 104_857_600,
  DLQ_MAX_ITEMS: 1_000,
  DLQ_MAX_AGE_MS: 2_592_000_000,
  MAX_CELL_MESSAGES: 10,
  MAX_HANDLER_COMPLEXITY: 10,
  MAX_WORKER_BUNDLE_BYTES: 65_536,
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
} as const;
Object.freeze(FROZEN_LIMITS);

export const TOKEN_CAGE = {
  L1_STATUS_TOKENS: 200,
  L1_STATUS_BYTES: 800,
  L2_CAPS_TOKENS: 150,
  L2_CAPS_BYTES: 600,
  L2_ENTRY_TOKENS: 30,
  L3_LEAF_TOKENS: 500,
  L3_LEAF_BYTES: 2_000,
  ENVELOPE_MAX_BYTES: 16_384,
  SKILL_MD_TOKENS: 500,
} as const;
Object.freeze(TOKEN_CAGE);

export const DEFAULT_SYSTEM_LIMITS: SystemLimits = Object.freeze({
  timeout_ms: 10_000,
  lease_ttl_ms: 30_000,
  max_attempts: 3,
  max_prefetch_bytes: 1_048_576,
  max_call_egress_bytes: 5_242_880,
  max_indexes: 8,
  max_webhook_payload_bytes: 1_048_576,
  dedup_ttl_ms: 7 * DAY_MS,
  max_pending_applies: 3,
  max_journal_hot_days: 30,
});

export const DEFAULT_SYSTEM_BLOBS: SystemBlobConfig = Object.freeze({
  max_upload_bytes: 10_485_760,
  allowed_mime: Object.freeze(["application/pdf", "application/json"]),
  strict_blob_isolation: true,
});

export const SYSTEM_MANIFEST_VERSION = "1.0.0" as const;

export const AWAITING_APPROVAL_STATUS = "awaiting_approval";

export const RESERVED_VIEW_PARAMS: readonly string[] = Object.freeze(["scope_key", "cursor", "cursor_priority", "cut_key", "limit"]);

export const ARCHIVE_LIMITS: Readonly<{ MAX_FILES: number; MAX_BYTES: number; SKIP_DIRS: readonly string[] }> = frozen({
  MAX_FILES: 1_024,
  MAX_BYTES: 8_388_608,
  SKIP_DIRS: Object.freeze([".capcli", ".git", "node_modules"]),
});

export const MAX_BUDGET_TOKENS: number = TOKEN_CAGE.L3_LEAF_TOKENS;
export const MAX_LIMIT_ROWS: number = FROZEN_LIMITS.MAX_VIEW_ROWS;
export const MAX_TURN_BUDGET = 1_000_000 as const;

export const TRANSPORT_HEADERS = {
  TTY: "x-capcli-tty",
  EXPLICIT_FORMAT: "x-capcli-explicit-format",
  SCOPE: "x-capcli-scope",
  INTENT: "x-capcli-intent",
  CORR: "x-capcli-corr",
  PICK: "x-capcli-pick",
  OUT: "x-capcli-out",
  DRY_RUN: "x-capcli-dry_run",
  CONFIRM: "x-capcli-confirm",
  ENV: "x-capcli-env",
  QUIET: "x-capcli-quiet",
  NO_COLOR: "x-capcli-no_color",
  SESSION: "x-capcli-session",
} as const;
Object.freeze(TRANSPORT_HEADERS);

export const OUTPUT_FORMATS: readonly OutputFormat[] = Object.freeze(["compact", "json", "human"]);

export const RUNTIME_ENVS: readonly RuntimeEnv[] = Object.freeze(["dev", "sim", "prod"]);

export const TOPOLOGY_MODES: readonly TopologyMode[] = Object.freeze(["standalone", "sharded"]);

export const ARCHIVE_MODES: readonly JournalArchiveMode[] = Object.freeze(["disabled", "archive"]);

export const SIM_MODES: readonly SimMode[] = Object.freeze(["mock", "sandbox", "dry-run", "prod-only"]);

export const CHANGE_CLASSES: readonly ChangeClass[] = Object.freeze([
  "additive_test",
  "additive_surface",
  "tightening",
  "loosening",
  "golden_edit",
  "retire",
]);

export const PENDING_APPLY_STATUSES: readonly QueuedApplyStatus[] = Object.freeze(["pending", "approved", "rejected", "expired"]);

export const TAINT_VALUES: readonly ["clean", "untrusted"] = Object.freeze(["clean", "untrusted"] as const);

export const PRINCIPALS: readonly Principal[] = Object.freeze(["human", "agent", "service"]);

export const EFFECT_KINDS: readonly ["Mutate", "Send", "Cancel", "Io", "Fail"] = Object.freeze([
  "Mutate",
  "Send",
  "Cancel",
  "Io",
  "Fail",
] as const);

export const HTTP_METHODS: readonly HttpMethod[] = Object.freeze(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export const AUTH_TYPES: readonly HttpAuthType[] = Object.freeze(["bearer", "basic", "hmac"]);

export const DELIVERY_MODES: readonly IoDeliveryMode[] = Object.freeze(["idempotent", "at_most_once"]);

export const WEBHOOK_SCHEMES: readonly WebhookScheme[] = Object.freeze(["hmac_sha256", "stripe_v1", "rfc_standard", "ed25519"]);

export const SIGNAL_PRIORITIES: readonly SignalPriority[] = Object.freeze(["CONTROL", "OPS", "WORK"]);

export const SIGNAL_STATUSES: readonly SignalStatus[] = Object.freeze([
  "queued",
  "leased",
  "committed",
  "cancelled",
  "cancelled_revoked",
  "expired",
  "dlq",
  "ambiguous",
]);

export const IO_OUTBOX_STATUSES: readonly IoOutboxStatus[] = Object.freeze(["pending", "in_flight", "done", "ambiguous", "failed"]);

export const CELL_STATUSES: readonly CellStatus[] = Object.freeze(["active", "paused", "quarantined", "retired", "deleted"]);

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

export const INIT_PROFILES: readonly ["minimal", "knowledge-graph", "observability"] = Object.freeze([
  "minimal",
  "knowledge-graph",
  "observability",
] as const satisfies readonly InitProfileName[]);

export const ENTITY_ID_RE: RegExp = /^[A-Za-z0-9_-]{1,64}$/;
export const FIELD_PATH_RE: RegExp = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;
export const SHA256_HEX_RE: RegExp = /^[0-9a-f]{64}$/;
export const SNAPSHOT_ID_RE: RegExp = /^snap_[0-9]+_[0-9a-f]{8}$/;
export const CRLF_RE: RegExp = /[\r\n\0]/;
export const TOPIC_RE: RegExp = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;

const assertPattern = (value: string, pattern: RegExp, label: string): string =>
  pattern.test(value) ? value : contractFail(`invalid ${label} ${JSON.stringify(value)}`);

export function assertEntityId(value: string, label: string): string {
  return assertPattern(value, ENTITY_ID_RE, label);
}

export function assertFieldPath(value: string, label: string): string {
  return assertPattern(value, FIELD_PATH_RE, label);
}

export function assertSha256Hex(digest: string, culprit: Culprit = "caller"): string {
  if (!SHA256_HEX_RE.test(digest)) throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "invalid sha256 hex digest", culprit });
  return digest;
}

export function assertSnapshotId(value: string): string {
  if (!SNAPSHOT_ID_RE.test(value))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `unsafe snapshot id ${value}`, culprit: "engine" });
  return value;
}

export const isVaultRef = (value: string): value is VaultRef => value.startsWith("vault://") && value.length > 8;

export function assertVaultRef(value: string): VaultRef {
  if (!isVaultRef(value))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid vault_ref ${JSON.stringify(value)}`, culprit: "caller" });
  return value;
}

export const isEndpointRef = (value: string): value is EndpointRef => value.startsWith("endpoint://") && value.length > 11;

export function hasCtrlChar(value: string, allowedChars = ""): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x202a && code <= 0x202e) return true;
    if (code >= 0x2066 && code <= 0x2069) return true;
    if (code === 0x7f) return true;
    if (code <= 0x1f && !allowedChars.includes(value.charAt(i))) return true;
  }
  return false;
}
