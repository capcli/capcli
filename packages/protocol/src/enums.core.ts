import type { CellStatus } from "./cell.types.js";
import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import type { IoOutboxStatus } from "./engine-lifecycle.types.js";
import type { QueuedApplyStatus } from "./protocol.types.js";
import type { HttpAuthType, HttpMethod, IoDeliveryMode, WebhookScheme } from "./resource.types.js";
import type { ChangeClass, JournalArchiveMode, OutputFormat, RuntimeEnv, SimMode, TopologyMode } from "./system.types.js";
import type { InitProfileName } from "./template.types.js";
import type { JournalOutcome, Principal, SignalPriority, SignalStatus } from "./wire.types.js";

export const TRANSPORT_HEADERS: Readonly<{
  readonly TTY: "x-capcli-tty";
  readonly EXPLICIT_FORMAT: "x-capcli-explicit-format";
  readonly SCOPE: "x-capcli-scope";
  readonly INTENT: "x-capcli-intent";
  readonly CORR: "x-capcli-corr";
  readonly PICK: "x-capcli-pick";
  readonly OUT: "x-capcli-out";
  readonly DRY_RUN: "x-capcli-dry_run";
  readonly CONFIRM: "x-capcli-confirm";
  readonly ENV: "x-capcli-env";
  readonly QUIET: "x-capcli-quiet";
  readonly NO_COLOR: "x-capcli-no_color";
  readonly SESSION: "x-capcli-session";
}> = Object.freeze({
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
});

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

export function assertRuntimeEnvConfigCore(env: Readonly<Record<string, string | undefined>>): void {
  const envOverride = env["CAPCLI_ENV"];
  if (envOverride !== undefined && !RUNTIME_ENVS.some((env) => env === envOverride))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid CAPCLI_ENV ${JSON.stringify(envOverride)}; valid values: dev|sim|prod`,
      culprit: "caller",
    });
  const override = env["CAPCLI_WORKER_SANDBOX"];
  if (override !== undefined && override !== "required" && override !== "cooperative")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid CAPCLI_WORKER_SANDBOX ${JSON.stringify(override)}; valid values: required|cooperative`,
      culprit: "caller",
    });
}
