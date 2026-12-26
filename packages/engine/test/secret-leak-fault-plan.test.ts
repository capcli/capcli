import { describe, expect, test } from "bun:test";
import { DiagCode } from "@capcli/protocol";
import { hmacSha256Hex } from "@capcli/runtime";
import { planTurnFaultCore } from "../src/dispatch-commit.core.js";
import type { SignalRow } from "../src/store.types.js";

describe("secret leak fault plan confidence law", () => {
  test("low confidence neither revokes nor pauses; high does both", () => {
    const signal: SignalRow = {
      id: "sig_1",
      target: "cell.go",
      partition_key: null,
      target_cell: "cell",
      payload_ref: "payload://p",
      permit_id: "perm_1",
      root_id: "perm_root",
      scope_key: "s1",
      corr_id: "corr_1",
      causation_id: null,
      cancel_key: null,
      deliver_at: 1_000,
      idempotency_key: "idem_1",
      priority: "WORK",
      schema_ver: 1,
      precondition_json: null,
      taint: "clean",
      status: "leased",
      leased_until: null,
      attempts: 1,
      audit_meta_json: null,
    };
    const lowPlan = planTurnFaultCore({
      signal,
      errorCode: DiagCode.E_SECRET_LEAK,
      culprit: "cell",
      reason: "vault secret detected in payload (confidence=low kind=raw)",
      nowMs: 2_000,
      durationMs: 1,
      maxAttempts: 3,
      budgetDebited: true,
      hmac: hmacSha256Hex,
    });
    expect(lowPlan.revokePermitId).toBe(null);
    expect(lowPlan.pauseEngineDispatch).toBe(false);
    const highPlan = planTurnFaultCore({
      signal,
      errorCode: DiagCode.E_SECRET_LEAK,
      culprit: "cell",
      reason: "vault secret detected in payload (confidence=high kind=hex)",
      nowMs: 2_000,
      durationMs: 1,
      maxAttempts: 3,
      budgetDebited: true,
      hmac: hmacSha256Hex,
    });
    expect(highPlan.revokePermitId).toBe("perm_1");
    expect(highPlan.pauseEngineDispatch).toBe(true);
  });
});
