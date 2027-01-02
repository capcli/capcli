import { describe, expect, test } from "bun:test";
import { DiagCode } from "@capcli/protocol";
import type { SimulateTurnInput } from "@capcli/protocol";
import { assertPreTurnPolicyCore, collectPreTurnDenialsCore, evaluateAdmissionFenceCore } from "../src/admit.core.js";
import type { AdmissionContext, ClaimedTurnContext, PreTurnPolicyInput } from "../src/engine.types.js";
import { evaluateDryRunWouldDenyCore } from "../src/exec.core.js";
import { assertPreTurnPermitCore, buildClaimedTurnContextCore } from "../src/exec.core.js";
import type { CellRow, SignalRow } from "../src/store-rows.types.js";

const NOW = 1_000;
const base: PreTurnPolicyInput = {
  permit_revoked: false,
  root_revoked: false,
  permit_expires_at: null,
  permit_paused_until: null,
  permit_budget: 5,
  root_budget: 5,
  continuation: false,
  permit_scope_key: "tenant_acme",
  scope_key: "tenant_acme",
  required_right: "emit:ledger.append",
  permit_rights: ["emit:ledger.append"],
  taint: "clean",
  require_clean: true,
  target: "ledger.append",
  cell_quarantined: false,
  expected_epoch: 3,
  live_epoch: 3,
  fence_view_id: "ledger_queue",
  fence_match: true,
  nowMs: NOW,
};

const scenarios: readonly { readonly label: string; readonly input: PreTurnPolicyInput; readonly codes: readonly string[] }[] = [
  { label: "clean", input: base, codes: [] },
  { label: "revoked leaf", input: { ...base, permit_revoked: true }, codes: [DiagCode.E_PERMIT_REVOKED] },
  { label: "revoked root", input: { ...base, root_revoked: true }, codes: [DiagCode.E_PERMIT_REVOKED] },
  { label: "expired", input: { ...base, permit_expires_at: NOW }, codes: [DiagCode.E_PERMIT_INVALID] },
  { label: "paused", input: { ...base, permit_paused_until: NOW + 1 }, codes: [DiagCode.E_THRASH_COOLDOWN] },
  { label: "leaf budget", input: { ...base, permit_budget: 0 }, codes: [DiagCode.E_BUDGET_EXHAUSTED] },
  { label: "root budget", input: { ...base, root_budget: 0 }, codes: [DiagCode.E_BUDGET_EXHAUSTED] },
  { label: "scope escape", input: { ...base, scope_key: "tenant_other" }, codes: [DiagCode.E_SCOPE_DENIED] },
  { label: "empty permit scope", input: { ...base, permit_scope_key: "" }, codes: [DiagCode.E_SCOPE_DENIED] },
  { label: "empty requested scope", input: { ...base, permit_scope_key: "*", scope_key: "" }, codes: [DiagCode.E_SCOPE_DENIED] },
  { label: "missing right", input: { ...base, permit_rights: [] }, codes: [DiagCode.E_PERMISSION_DENIED] },
  { label: "taint", input: { ...base, taint: "untrusted" }, codes: [DiagCode.E_TAINT_REJECTED] },
  { label: "quarantined", input: { ...base, cell_quarantined: true }, codes: [DiagCode.E_CONTRACT_VIOLATION] },
  { label: "epoch fence", input: { ...base, expected_epoch: 2 }, codes: [DiagCode.E_STALE_FENCE] },
  { label: "view fence", input: { ...base, fence_match: false }, codes: [DiagCode.E_CAS_DRIFT] },
  {
    label: "continuation exempt from leaf expiry and budget",
    input: { ...base, continuation: true, permit_expires_at: 1, permit_budget: 0 },
    codes: [],
  },
  {
    label: "continuation still bound by root budget",
    input: { ...base, continuation: true, permit_expires_at: 1, permit_budget: 0, root_budget: 0 },
    codes: [DiagCode.E_BUDGET_EXHAUSTED],
  },
  {
    label: "multi denial order",
    input: {
      ...base,
      permit_revoked: true,
      permit_expires_at: 1,
      permit_paused_until: NOW + 1,
      permit_budget: 0,
      scope_key: "tenant_other",
      permit_rights: [],
      taint: "untrusted",
      cell_quarantined: true,
      expected_epoch: 2,
      fence_match: false,
    },
    codes: [
      DiagCode.E_PERMIT_REVOKED,
      DiagCode.E_PERMIT_INVALID,
      DiagCode.E_THRASH_COOLDOWN,
      DiagCode.E_BUDGET_EXHAUSTED,
      DiagCode.E_SCOPE_DENIED,
      DiagCode.E_PERMISSION_DENIED,
      DiagCode.E_TAINT_REJECTED,
      DiagCode.E_CONTRACT_VIOLATION,
      DiagCode.E_STALE_FENCE,
      DiagCode.E_CAS_DRIFT,
    ],
  },
];

const thrown = (fn: () => void): { readonly code: string; readonly remedy: string } => {
  try {
    fn();
    return { code: "NO_ERROR", remedy: "" };
  } catch (err) {
    const diagnostic: object | undefined = err instanceof Error ? Object.getOwnPropertyDescriptor(err, "diagnostic")?.value : undefined;
    if (typeof diagnostic !== "object" || diagnostic === null) return { code: "RAW", remedy: String(err) };
    return {
      code: String(Object.getOwnPropertyDescriptor(diagnostic, "code")?.value ?? "UNKNOWN"),
      remedy: String(Object.getOwnPropertyDescriptor(diagnostic, "remedy")?.value ?? ""),
    };
  }
};

describe("admission pre-turn policy parity", () => {
  test("collect mode denial set equals live throw-first code and message for every scenario", () => {
    for (const scenario of scenarios) {
      const collected = collectPreTurnDenialsCore(scenario.input);
      expect(`${scenario.label}:${collected.map((d) => d.code).join(",")}`).toBe(`${scenario.label}:${scenario.codes.join(",")}`);
      const live = thrown(() => assertPreTurnPolicyCore(scenario.input));
      const first = collected[0];
      if (first === undefined) {
        expect(`${scenario.label}:${live.code}`).toBe(`${scenario.label}:NO_ERROR`);
      } else {
        expect(`${scenario.label}:${live.code}`).toBe(`${scenario.label}:${first.code}`);
        expect(live.remedy).toBe(first.error.diagnostic.remedy);
      }
    }
  });

  test("permit and fence stages partition the same ordered denial list", () => {
    const input: PreTurnPolicyInput = { ...base, permit_revoked: true, expected_epoch: 2, fence_match: false };
    expect(collectPreTurnDenialsCore(input, "permit").map((d) => d.code)).toEqual([DiagCode.E_PERMIT_REVOKED]);
    expect(collectPreTurnDenialsCore(input, "fence").map((d) => d.code)).toEqual([DiagCode.E_STALE_FENCE, DiagCode.E_CAS_DRIFT]);
    expect(thrown(() => assertPreTurnPolicyCore(input, "fence")).code).toBe(DiagCode.E_STALE_FENCE);
  });
});

const signalRow = (overrides: Partial<SignalRow>): SignalRow => ({
  id: "sig_1",
  target: "ledger.append",
  target_cell: null,
  payload_ref: "{}",
  permit_id: "perm_leaf",
  root_id: "perm_root",
  scope_key: "tenant_acme",
  corr_id: "corr_1",
  causation_id: null,
  cancel_key: null,
  deliver_at: NOW,
  idempotency_key: "idem_1",
  priority: "WORK",
  schema_ver: 1,
  precondition_json: null,
  taint: "clean",
  status: "leased",
  leased_until: null,
  attempts: 1,
  audit_meta_json: null,
  partition_key: "",
  ...overrides,
});

interface TurnCtxPatch {
  readonly quarantined?: boolean;
  readonly permit_revoked?: boolean;
  readonly permit_rights?: readonly string[];
  readonly permit_scope_key?: string;
  readonly signal_taint?: "clean" | "untrusted";
}

const turn_ctx = (patch: TurnCtxPatch): ClaimedTurnContext => {
  const built = buildClaimedTurnContextCore(
    signalRow({}),
    null,
    { cell: null, permit: null, root_permit: null, corr_turn_count: 0, registry_json: null },
    { max_attempts: 3, max_call_egress_bytes: 65_536 },
  );
  return {
    ...built,
    quarantined: patch.quarantined ?? false,
    permit_scope_key: patch.permit_scope_key ?? "tenant_acme",
    permit_rights: patch.permit_rights ?? ["emit:ledger.append"],
    permit_revoked: patch.permit_revoked ?? false,
    permit_paused_until: null,
    permit_budget: 5,
    permit_expires_at: null,
    root_revoked: false,
    root_budget: 5,
    fence_spec: null,
    live_epoch: 3,
    inbound_require_right: "emit:ledger.append",
    require_clean: true,
    signal_taint: patch.signal_taint ?? "clean",
  };
};

const admissionCtx = (ctx: ClaimedTurnContext): AdmissionContext => ({
  instance_env: "dev",
  resolved_target: "ledger.append",
  cell_type: "ledger",
  partition_key: "",
  live_epoch: ctx.live_epoch,
  fence_cols: [],
  target_key: "ledger.append",
  permit_scope_key: ctx.permit_scope_key,
  permit_rights: ctx.permit_rights,
  required_right: ctx.inbound_require_right ?? "emit:ledger.append",
  root_id: "perm_root",
  corr_turn_count: 0,
  turn_budget_ceiling: null,
  queue_full: false,
  vault_refs: [],
});

const dryInput = (ctx: ClaimedTurnContext): SimulateTurnInput => ({
  target: "ledger.append",
  payload: {},
  permit_id: "perm_leaf",
  scope_key: "tenant_acme",
  taint: ctx.signal_taint,
  expected_epoch: 3,
});

describe("live pre-turn and dry-run caller parity", () => {
  const cases: readonly { readonly label: string; readonly ctx: ClaimedTurnContext; readonly rawCell: CellRow | null }[] = [
    { label: "clean", ctx: turn_ctx({}), rawCell: null },
    { label: "revoked", ctx: turn_ctx({ permit_revoked: true }), rawCell: null },
    { label: "missing right", ctx: turn_ctx({ permit_rights: [] }), rawCell: null },
    { label: "taint", ctx: turn_ctx({ signal_taint: "untrusted" }), rawCell: null },
    { label: "scope", ctx: turn_ctx({ permit_scope_key: "tenant_other" }), rawCell: null },
    {
      label: "quarantined",
      ctx: turn_ctx({ quarantined: true }),
      rawCell: {
        cell_type: "ledger",
        scope_key: "tenant_acme",
        partition_key: "",
        schema_ver: 1,
        state_epoch: 3,
        taint: "clean",
        json_state: "{}",
        status: "quarantined",
        paused_until: null,
        retired_at: null,
        deleted_at: null,
        last_ts: NOW,
      },
    },
  ];
  test("dry-run would_deny first code equals live first denial; clean passes both", () => {
    for (const { label, ctx, rawCell } of cases) {
      const dry = evaluateDryRunWouldDenyCore({
        input: dryInput(ctx),
        adm: admissionCtx(ctx),
        turn_ctx: ctx,
        signal: signalRow({ taint: ctx.signal_taint }),
        rawCell,
        actualViewFenceSha256: null,
        nowMs: NOW,
      });
      const live = thrown(() => assertPreTurnPermitCore(ctx, signalRow({ taint: ctx.signal_taint }), NOW));
      if (dry.length === 0) {
        expect(`${label}:${live.code}`).toBe(`${label}:NO_ERROR`);
      } else {
        expect(`${label}:${live.code}`).toBe(`${label}:${dry[0]}`);
      }
    }
  });

  test("dry-run fence denial matches live fence stage code", () => {
    const ctx = turn_ctx({});
    const view_fence = { view_id: "ledger_queue", params: {}, expected_result_sha256: "expected_sha" };
    const dry = evaluateDryRunWouldDenyCore({
      input: { ...dryInput(ctx), expected_epoch: 2, view_fence: view_fence },
      adm: admissionCtx(ctx),
      turn_ctx: ctx,
      signal: signalRow({}),
      rawCell: null,
      actualViewFenceSha256: "actual_sha",
      nowMs: NOW,
    });
    expect(dry).toEqual([DiagCode.E_STALE_FENCE, DiagCode.E_CAS_DRIFT]);
    const live_epoch = evaluateAdmissionFenceCore({
      kind: "epoch",
      expected_epoch: 2,
      live_epoch: ctx.live_epoch,
      target_key: "ledger.append",
      fence_cols: [],
    });
    const liveView = evaluateAdmissionFenceCore({ kind: "view", view_fence, actual_result_sha256: "actual_sha" });
    expect([live_epoch?.code, liveView?.code]).toEqual([...dry]);
    expect(
      evaluateAdmissionFenceCore({ kind: "epoch", expected_epoch: 3, live_epoch: 3, target_key: "ledger.append", fence_cols: [] }),
    ).toBeNull();
    expect(evaluateAdmissionFenceCore({ kind: "view", view_fence, actual_result_sha256: "expected_sha" })).toBeNull();
    expect(evaluateAdmissionFenceCore({ kind: "view", view_fence: null, actual_result_sha256: null })).toBeNull();
  });
});
