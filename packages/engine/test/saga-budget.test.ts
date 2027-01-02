import { describe, expect, test } from "bun:test";
import { DiagCode } from "@capcli/protocol";
import { hmacSha256Hex } from "@capcli/runtime";
import { planTurnFaultCore } from "../src/dispatch.core.js";
import { assertPreTurnPermitCore, buildClaimedTurnContextCore } from "../src/exec.core.js";
import { decodeRegistryView } from "../src/registry.core.js";
import type { SignalRow } from "../src/store-rows.types.js";

const signalRow = (overrides: Partial<SignalRow>): SignalRow => ({
  id: "sig_1",
  partition_key: null,
  target: "escrow_order:ord_1.checkout_submitted",
  target_cell: null,
  payload_ref: "{}",
  permit_id: "perm_leaf",
  root_id: "perm_root",
  scope_key: "tenant_acme",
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
  ...overrides,
});

describe("budget continuation law", () => {
  const ctxWith = (permit_budget: number, root_budget: number, permit_expires_at: number | null = 500) => {
    const base = buildClaimedTurnContextCore(
      signalRow({}),
      null,
      { cell: null, permit: null, root_permit: null, corr_turn_count: 0, registry_json: null },
      { max_attempts: 3, max_call_egress_bytes: 65_536 },
    );
    return {
      ...base,
      permit_revoked: false,
      permit_scope_key: "tenant_acme",
      permit_budget,
      permit_expires_at,
      root_revoked: false,
      root_budget,
    };
  };

  test("external initiation requires leaf budget and unexpired leaf", () => {
    expect(() => assertPreTurnPermitCore(ctxWith(0, 100, null), signalRow({}), 1_000)).toThrow("permit budget exhausted");
    expect(() => assertPreTurnPermitCore(ctxWith(5, 100), signalRow({}), 1_000)).toThrow("permit expired");
  });

  test("continuation runs on root pool despite leaf exhaustion and expiry", () => {
    const continuation = signalRow({ causation_id: "sig_parent" });
    expect(() => assertPreTurnPermitCore(ctxWith(0, 100), continuation, 1_000)).not.toThrow();
    expect(() => assertPreTurnPermitCore(ctxWith(0, 0), continuation, 1_000)).toThrow("permit budget exhausted");
  });

  test("engine fault refund returns continuation debit to root only", () => {
    const plan = planTurnFaultCore({
      signal: signalRow({ causation_id: "sig_parent" }),
      error_code: DiagCode.E_WORKER_CRASH,
      culprit: "engine",
      reason: "boom",
      nowMs: 1_000,
      durationMs: 1,
      max_attempts: 3,
      budget_debited: true,
      hmac: hmacSha256Hex,
      leak_confidence: null,
    });
    expect(plan.refund_budget_permit_ids).toEqual(["perm_root"]);
    const externalPlan = planTurnFaultCore({
      signal: signalRow({}),
      error_code: DiagCode.E_WORKER_CRASH,
      culprit: "engine",
      reason: "boom",
      nowMs: 1_000,
      durationMs: 1,
      max_attempts: 3,
      budget_debited: true,
      hmac: hmacSha256Hex,
      leak_confidence: null,
    });
    expect(externalPlan.refund_budget_permit_ids).toEqual(["perm_leaf", "perm_root"]);
  });
});

describe("registry view root_only decode", () => {
  test("decodeRegistryView passes root_only through and rejects non-boolean", () => {
    const raw = { key_col: "id", optional_params: [], fence_cols: ["id"], columns: [], root_only: true };
    expect(decodeRegistryView(raw, "order_summary").root_only).toBe(true);
    expect(decodeRegistryView({ key_col: "id", optional_params: [], fence_cols: [], columns: [] }, "order_summary").root_only).toBe(false);
    expect(() => decodeRegistryView({ ...raw, root_only: "yes" }, "order_summary")).toThrow("root_only");
  });
});
