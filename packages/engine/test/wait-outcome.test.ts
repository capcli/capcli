import { describe, expect, test } from "bun:test";
import { DiagCode } from "@capcli/protocol";
import type { WaitOutcome } from "@capcli/protocol";
import { type WaitSignalRow, classifyWaitOutcomeCore } from "../src/wait-outcome.core.js";

const row = (id: string, status: string, overrides: Partial<WaitSignalRow> = {}): WaitSignalRow => ({
  id,
  target: `${id}.go`,
  status,
  attempts: 0,
  deliver_at: 1_000,
  error_code: null,
  effects_json: null,
  logs_json: null,
  ...overrides,
});

const classify = (
  rows: readonly WaitSignalRow[],
  ioStatuses: readonly string[] = [],
  nowMs = 1_000,
  deadlineMs = 5_000,
): WaitOutcome | null => classifyWaitOutcomeCore(rows, ioStatuses, nowMs, deadlineMs);

describe("wait outcome classification", () => {
  test("all committed settles with no failures", () => {
    expect(classify([row("a", "committed"), row("b", "committed")])).toEqual({ status: "settled", failures: [] });
  });

  test("plain cancelled is a benign terminal beside committed", () => {
    expect(classify([row("a", "committed"), row("timer", "cancelled")])).toEqual({ status: "settled", failures: [] });
  });

  test("done and failed io rows do not block settled", () => {
    expect(classify([row("a", "committed")], ["done", "failed"])).toEqual({ status: "settled", failures: [] });
  });

  test("pending or in-flight io blocks settled and keeps polling", () => {
    expect(classify([row("a", "committed")], ["pending"])).toBeNull();
    expect(classify([row("a", "committed")], ["in_flight"])).toBeNull();
  });

  test("dlq is dead_lettered with Fail terminal_reason and journal error_code", () => {
    const outcome = classify([
      row("a", "dlq", {
        attempts: 3,
        error_code: DiagCode.E_CONTRACT_VIOLATION,
        effects_json: '[{"kind":"Fail","terminal_reason":"insufficient funds"}]',
        logs_json: '["fallback log"]',
      }),
    ]);
    expect(outcome).toEqual({
      status: "dead_lettered",
      failures: [
        {
          signal_id: "a",
          target: "a.go",
          signal_status: "dlq",
          attempts: 3,
          error_code: DiagCode.E_CONTRACT_VIOLATION,
          reason: "insufficient funds",
        },
      ],
    });
  });

  test("child dlq among committed still dead-letters with only the dlq failure", () => {
    const outcome = classify([
      row("parent", "committed"),
      row("child", "dlq", { attempts: 2, error_code: DiagCode.E_WORKER_CRASH, effects_json: "[]", logs_json: '["worker died"]' }),
      row("sibling", "committed"),
    ]);
    expect(outcome).toEqual({
      status: "dead_lettered",
      failures: [
        {
          signal_id: "child",
          target: "child.go",
          signal_status: "dlq",
          attempts: 2,
          error_code: DiagCode.E_WORKER_CRASH,
          reason: "worker died",
        },
      ],
    });
  });

  test("expired and cancelled_revoked are rejected with failures", () => {
    const outcome = classify([
      row("a", "expired", { attempts: 1, error_code: DiagCode.E_TXN_TIMEOUT, logs_json: '["deadline passed"]' }),
      row("b", "cancelled_revoked", { error_code: DiagCode.E_PERMIT_REVOKED }),
      row("c", "committed"),
    ]);
    expect(outcome).toEqual({
      status: "rejected",
      failures: [
        {
          signal_id: "a",
          target: "a.go",
          signal_status: "expired",
          attempts: 1,
          error_code: DiagCode.E_TXN_TIMEOUT,
          reason: "deadline passed",
        },
        { signal_id: "b", target: "b.go", signal_status: "cancelled_revoked", attempts: 0, error_code: DiagCode.E_PERMIT_REVOKED },
      ],
    });
  });

  test("empty correlation is rejected as missing", () => {
    expect(classify([])).toEqual({
      status: "rejected",
      failures: [{ signal_id: "", target: "", signal_status: "missing", attempts: 0, reason: "no signals found for correlation" }],
    });
  });

  test("ambiguous signal parks at the gate", () => {
    expect(classify([row("a", "committed"), row("b", "ambiguous")])).toEqual({ status: "parked_gate", failures: [] });
  });

  test("ambiguous io row parks at the gate", () => {
    expect(classify([row("a", "committed")], ["ambiguous"])).toEqual({ status: "parked_gate", failures: [] });
  });

  test("future queued saga timer parks in backoff with earliest deliver_at", () => {
    const outcome = classify([
      row("a", "committed"),
      row("timer", "queued", { deliver_at: 9_000 }),
      row("later", "queued", { deliver_at: 12_000 }),
    ]);
    expect(outcome).toEqual({ status: "parked_backoff", failures: [], next_deliver_at: 9_000 });
  });

  test("leased work or a near-term queued signal keeps polling instead of backoff", () => {
    expect(classify([row("a", "leased"), row("timer", "queued", { deliver_at: 9_000 })])).toBeNull();
    expect(classify([row("timer", "queued", { deliver_at: 1_250 })])).toBeNull();
    expect(classify([row("timer", "queued", { deliver_at: 9_000 })], ["pending"])).toBeNull();
  });

  test("unfinished work at the deadline times out", () => {
    const leased = classify([row("a", "leased")], [], 5_000, 5_000);
    expect(leased?.status).toBe("timeout");
    expect(leased?.reason).toBe("leased_stranded");
    expect(leased?.failures[0]?.signal_id).toBe("a");
    expect(classify([row("a", "committed")], ["pending"], 6_000, 5_000)).toEqual({
      status: "timeout",
      failures: [],
      reason: "io_pending",
    });
  });

  test("dlq wins over ambiguous and deadline", () => {
    const outcome = classify([row("a", "dlq", { logs_json: '["boom"]' }), row("b", "ambiguous")], ["ambiguous"], 9_000, 5_000);
    expect(outcome?.status).toBe("dead_lettered");
  });
});
