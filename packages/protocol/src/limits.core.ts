import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import { frozen } from "./object.core.js";
import type { SystemBlobConfig, SystemLimits } from "./system.types.js";

export const DAY_MS = 86_400_000 as const;

export const CAPCLI_VERSION = "1.0.0" as const;
export const SKILL_MD_FILE = "SKILL.md" as const;
export const WEBHOOK_ALLOW_PLAINTEXT_ENV = "CAPCLI_WEBHOOK_ALLOW_PLAINTEXT_NONLOOPBACK" as const;

export const FROZEN_LIMITS: Readonly<{
  MAX_UPCAST_EGRESS_BYTES: number;
  MAX_RPC_BYTES: number;
  RPC_TIMEOUT_MS: number;
  RPC_CONNECT_TIMEOUT_MS: number;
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
  MAX_UPCAST_EGRESS_BYTES: 1_048_576,
  MAX_RPC_BYTES: 16_777_216,
  RPC_TIMEOUT_MS: 30_000,
  RPC_CONNECT_TIMEOUT_MS: 5_000,
  BLOB_GC_GRACE_MS: 300_000,
  TOMBSTONE_GRACE_MS: DAY_MS,
  TXN_CEILING_MS: 50,
  WAL_CHECKPOINT_TARGET_BYTES: 104_857_600,
  DLQ_MAX_ITEMS: 1_000,
  DLQ_MAX_AGE_MS: 30 * DAY_MS,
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
  SKILL_MD_TOKENS: number;
}> = frozen({
  L1_STATUS_TOKENS: 200,
  L1_STATUS_BYTES: 800,
  L2_CAPS_TOKENS: 150,
  L2_CAPS_BYTES: 600,
  L2_ENTRY_TOKENS: 30,
  L3_LEAF_TOKENS: 500,
  L3_LEAF_BYTES: 2_000,
  ENVELOPE_MAX_BYTES: 16_384,
  SKILL_MD_TOKENS: 500,
});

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

export const ARCHIVE_LIMITS: Readonly<{
  readonly MAX_FILES: 1_024;
  readonly MAX_BYTES: 8_388_608;
  readonly SKIP_DIRS: readonly string[];
}> = Object.freeze({
  MAX_FILES: 1_024,
  MAX_BYTES: 8_388_608,
  SKIP_DIRS: Object.freeze([".capcli", ".git", "node_modules"]),
});

export const MAX_BUDGET_TOKENS: number = TOKEN_CAGE.L3_LEAF_TOKENS;
export const MAX_LIMIT_ROWS: number = FROZEN_LIMITS.MAX_VIEW_ROWS;
export const MAX_TURN_BUDGET = 1_000_000 as const;

function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil: number, kind: string): void {
  if (tokens > tokenCeil)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `${kind} payload ${tokens} tokens exceeds ${tokenCeil}; re-read with --fields or --out`,
      culprit: "caller",
      measured: tokens,
      ceiling: tokenCeil,
    });
  if (bytes > byteCeil)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `${kind} payload ${bytes} bytes exceeds ${byteCeil}; re-read with --fields or --out`,
      culprit: "caller",
      measured: bytes,
      ceiling: byteCeil,
    });
}

const CAGE_BOUNDS: Readonly<Record<"status" | "caps" | "leaf" | "skill", readonly [number, number]>> = {
  status: [TOKEN_CAGE.L1_STATUS_TOKENS, TOKEN_CAGE.L1_STATUS_BYTES],
  caps: [TOKEN_CAGE.L2_CAPS_TOKENS, TOKEN_CAGE.L2_CAPS_BYTES],
  leaf: [TOKEN_CAGE.L3_LEAF_TOKENS, TOKEN_CAGE.L3_LEAF_BYTES],
  skill: [TOKEN_CAGE.SKILL_MD_TOKENS, TOKEN_CAGE.L3_LEAF_BYTES],
};

export const estimateTokenCountCore = (utf8Bytes: number): number => Math.ceil(utf8Bytes / 4);

export function assertTokenCage(kind: "status" | "caps" | "leaf" | "skill" | "json", utf8Bytes: number): void {
  if (kind === "json") {
    if (utf8Bytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES) {
      throw createCapcliError({
        code: DiagCode.E_NEEDS_INPUT,
        remedy: `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}; re-read with --fields or --out`,
        culprit: "caller",
        measured: utf8Bytes,
        ceiling: TOKEN_CAGE.ENVELOPE_MAX_BYTES,
      });
    }
    return;
  }
  const [tokCeil, byteCeil] = CAGE_BOUNDS[kind];
  enforceCage(estimateTokenCountCore(utf8Bytes), tokCeil, utf8Bytes, byteCeil, kind);
}
