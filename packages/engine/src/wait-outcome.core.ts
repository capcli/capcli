import { type JcsValue, type WaitFailure, type WaitOutcome, isArrayOf, isJcsObject, parseJcs } from "@capcli/protocol";

export interface WaitSignalRow {
  readonly id: string;
  readonly target: string;
  readonly status: string;
  readonly attempts: number;
  readonly deliver_at: number;
  readonly leased_until?: number | null;
  readonly error_code: string | null;
  readonly effects_json: string | null;
  readonly logs_json: string | null;
}

const parseJsonOrNull = (raw: string | null): JcsValue | null => {
  if (raw === null) return null;
  try {
    return parseJcs(raw);
  } catch {
    return null;
  }
};

const failReasonOf = (effectsJson: string | null): string | undefined => {
  const effects = parseJsonOrNull(effectsJson);
  if (!isArrayOf(effects)) return undefined;
  for (const effect of effects) {
    if (!isJcsObject(effect) || effect["kind"] !== "Fail") continue;
    const reason = effect["terminal_reason"];
    if (typeof reason === "string" && reason.length > 0) return reason;
  }
  return undefined;
};

const logReasonOf = (logsJson: string | null): string | undefined => {
  const logs = parseJsonOrNull(logsJson);
  if (!isArrayOf(logs)) return undefined;
  const first = logs[0];
  return typeof first === "string" && first.length > 0 ? first : undefined;
};

const failureOf = (row: WaitSignalRow): WaitFailure => {
  const reason = failReasonOf(row.effects_json) ?? logReasonOf(row.logs_json);
  return {
    signal_id: row.id,
    target: row.target,
    signal_status: row.status,
    attempts: row.attempts,
    ...(row.error_code !== null && row.error_code.length > 0 ? { error_code: row.error_code } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
};

const failuresOf = (rows: readonly WaitSignalRow[], statuses: readonly string[]): readonly WaitFailure[] =>
  rows.filter((r) => statuses.includes(r.status)).map(failureOf);

const backoffOutcomeOf = (rows: readonly WaitSignalRow[], ioBlocking: boolean, nowMs: number): WaitOutcome | null => {
  const queued = rows.filter((r) => r.status === "queued");
  if (ioBlocking || queued.length === 0 || rows.some((r) => r.status === "leased")) return null;
  if (!queued.every((r) => r.deliver_at > nowMs + 250)) return null;
  return { status: "parked_backoff", failures: [], next_deliver_at: Math.min(...queued.map((r) => r.deliver_at)) };
};

const timeoutOutcomeOf = (
  rows: readonly WaitSignalRow[],
  ioStatuses: readonly string[],
  ioBlocking: boolean,
  nowMs: number,
): WaitOutcome => {
  const leased = rows.filter((r) => r.status === "leased");
  const leaseExpiry = leased.reduce<number | null>(
    (acc, r) => (typeof r.leased_until === "number" ? Math.max(acc ?? 0, r.leased_until) : acc),
    null,
  );
  if (leased.length > 0 || ioStatuses.includes("in_flight")) {
    return {
      status: "timeout",
      failures: leased.map(failureOf),
      reason: "leased_stranded",
      ...(leaseExpiry !== null ? { lease_expires_at: leaseExpiry, retry_after_ms: Math.max(0, leaseExpiry - nowMs) } : {}),
    };
  }
  const queued = rows.filter((r) => r.status === "queued");
  if (queued.length > 0) {
    const nextDeliver = Math.min(...queued.map((r) => r.deliver_at));
    return {
      status: "timeout",
      failures: [],
      reason: nextDeliver > nowMs ? "queued_backoff" : "queued_no_dispatcher",
      next_deliver_at: nextDeliver,
      retry_after_ms: Math.max(0, nextDeliver - nowMs),
    };
  }
  if (ioBlocking) return { status: "timeout", failures: [], reason: "io_pending" };
  return { status: "timeout", failures: [], reason: "unsettled" };
};

export function classifyWaitOutcomeCore(
  rows: readonly WaitSignalRow[],
  ioStatuses: readonly string[],
  nowMs: number,
  deadlineMs: number,
): WaitOutcome | null {
  if (rows.length === 0)
    return {
      status: "rejected",
      failures: [{ signal_id: "", target: "", signal_status: "missing", attempts: 0, reason: "no signals found for correlation" }],
    };
  const dlq = failuresOf(rows, ["dlq"]);
  if (dlq.length > 0) return { status: "dead_lettered", failures: dlq };
  const rejected = failuresOf(rows, ["expired", "cancelled_revoked"]);
  if (rejected.length > 0) return { status: "rejected", failures: rejected };
  if (rows.some((r) => r.status === "ambiguous") || ioStatuses.includes("ambiguous")) return { status: "parked_gate", failures: [] };
  const ioBlocking = ioStatuses.some((s) => s === "pending" || s === "in_flight");
  if (!ioBlocking && rows.every((r) => r.status === "committed" || r.status === "cancelled")) return { status: "settled", failures: [] };
  const backoff = backoffOutcomeOf(rows, ioBlocking, nowMs);
  if (backoff !== null) return backoff;
  if (nowMs >= deadlineMs) return timeoutOutcomeOf(rows, ioStatuses, ioBlocking, nowMs);
  return null;
}
