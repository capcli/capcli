import { describe, expect, test } from "bun:test";
import { DiagCode } from "@capcli/protocol";
import type { SimulateTurnInput } from "@capcli/protocol";
import { assertPreTurnPolicyCore, collectPreTurnDenialsCore, evaluateAdmissionFenceCore } from "../src/dispatch-admit.core.js";
import { assertPreTurnPermitCore, buildClaimedTurnContextCore } from "../src/dispatch-exec.core.js";
import { evaluateDryRunWouldDenyCore } from "../src/dispatch-exec.core.js";
import type { PreTurnPolicyInput } from "../src/driver.types.js";
import type {
  AdmissionContext,
  ClaimedCellContext,
  ClaimedPermitContext,
  ClaimedRoutingContext,
  ClaimedTurnContext,
} from "../src/driver.types.js";
import type { CellRow, SignalRow } from "../src/store.types.js";

const NOW = 1_000;
const base: PreTurnPolicyInput = {
  permitRevoked: false,
  rootRevoked: false,
  permitExpiresAt: null,
  permitPausedUntil: null,
  permitBudget: 5,
  rootBudget: 5,
  continuation: false,
  permitScopeKey: "tenant_acme",
  scopeKey: "tenant_acme",
  requiredRight: "emit:ledger.append",
  permitRights: ["emit:ledger.append"],
  taint: "clean",
  requireClean: true,
  target: "ledger.append",
  cellQuarantined: false,
  expectedEpoch: 3,
  liveEpoch: 3,
  fenceViewId: "ledger_queue",
  fenceMatch: true,
  nowMs: NOW,
};

const scenarios: readonly { readonly label: string; readonly input: PreTurnPolicyInput; readonly codes: readonly string[] }[] = [
  { label: "clean", input: base, codes: [] },
  { label: "revoked leaf", input: { ...base, permitRevoked: true }, codes: [DiagCode.E_PERMIT_REVOKED] },
  { label: "revoked root", input: { ...base, rootRevoked: true }, codes: [DiagCode.E_PERMIT_REVOKED] },
  { label: "expired", input: { ...base, permitExpiresAt: NOW }, codes: [DiagCode.E_PERMIT_INVALID] },
  { label: "paused", input: { ...base, permitPausedUntil: NOW + 1 }, codes: [DiagCode.E_THRASH_COOLDOWN] },
  { label: "leaf budget", input: { ...base, permitBudget: 0 }, codes: [DiagCode.E_BUDGET_EXHAUSTED] },
  { label: "root budget", input: { ...base, rootBudget: 0 }, codes: [DiagCode.E_BUDGET_EXHAUSTED] },
  { label: "scope escape", input: { ...base, scopeKey: "tenant_other" }, codes: [DiagCode.E_SCOPE_DENIED] },
  { label: "empty permit scope", input: { ...base, permitScopeKey: "" }, codes: [DiagCode.E_SCOPE_DENIED] },
  { label: "empty requested scope", input: { ...base, permitScopeKey: "*", scopeKey: "" }, codes: [DiagCode.E_SCOPE_DENIED] },
  { label: "missing right", input: { ...base, permitRights: [] }, codes: [DiagCode.E_PERMISSION_DENIED] },
  { label: "taint", input: { ...base, taint: "untrusted" }, codes: [DiagCode.E_TAINT_REJECTED] },
  { label: "quarantined", input: { ...base, cellQuarantined: true }, codes: [DiagCode.E_CONTRACT_VIOLATION] },
  { label: "epoch fence", input: { ...base, expectedEpoch: 2 }, codes: [DiagCode.E_STALE_FENCE] },
  { label: "view fence", input: { ...base, fenceMatch: false }, codes: [DiagCode.E_CAS_DRIFT] },
  {
    label: "continuation exempt from leaf expiry and budget",
    input: { ...base, continuation: true, permitExpiresAt: 1, permitBudget: 0 },
    codes: [],
  },
  {
    label: "continuation still bound by root budget",
    input: { ...base, continuation: true, permitExpiresAt: 1, permitBudget: 0, rootBudget: 0 },
    codes: [DiagCode.E_BUDGET_EXHAUSTED],
  },
  {
    label: "multi denial order",
    input: {
      ...base,
      permitRevoked: true,
      permitExpiresAt: 1,
      permitPausedUntil: NOW + 1,
      permitBudget: 0,
      scopeKey: "tenant_other",
      permitRights: [],
      taint: "untrusted",
      cellQuarantined: true,
      expectedEpoch: 2,
      fenceMatch: false,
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
    const input: PreTurnPolicyInput = { ...base, permitRevoked: true, expectedEpoch: 2, fenceMatch: false };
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
  readonly cell?: Partial<ClaimedCellContext>;
  readonly permit?: Partial<ClaimedPermitContext>;
  readonly routing?: Partial<ClaimedRoutingContext>;
}

const turnCtx = (patch: TurnCtxPatch): ClaimedTurnContext => {
  const built = buildClaimedTurnContextCore(
    signalRow({}),
    null,
    { cell: null, permit: null, rootPermit: null, corrTurnCount: 0, registryJson: null },
    { max_attempts: 3, max_call_egress_bytes: 65_536 },
  );
  return {
    ...built,
    cell: { ...built.cell, quarantined: false, ...patch.cell },
    permit: {
      scopeKey: "tenant_acme",
      rights: ["emit:ledger.append"],
      revoked: false,
      pausedUntil: null,
      budget: 5,
      expiresAt: null,
      ...patch.permit,
    },
    root: { revoked: false, budget: 5 },
    fence: { spec: null, liveEpoch: 3 },
    routing: { ...built.routing, inboundRequireRight: "emit:ledger.append", requireClean: true, signalTaint: "clean", ...patch.routing },
  };
};

const admissionCtx = (ctx: ClaimedTurnContext): AdmissionContext => ({
  instanceEnv: "dev",
  resolvedTarget: "ledger.append",
  cellType: "ledger",
  partitionKey: "",
  liveEpoch: ctx.fence.liveEpoch,
  fenceCols: [],
  targetKey: "ledger.append",
  permitScopeKey: ctx.permit.scopeKey,
  permitRights: ctx.permit.rights,
  requiredRight: ctx.routing.inboundRequireRight ?? "emit:ledger.append",
  rootId: "perm_root",
  corrTurnCount: 0,
  turnBudgetCeiling: null,
  queueFull: false,
  vaultRefs: [],
});

const dryInput = (ctx: ClaimedTurnContext): SimulateTurnInput => ({
  target: "ledger.append",
  payload: {},
  permit_id: "perm_leaf",
  scope_key: "tenant_acme",
  taint: ctx.routing.signalTaint,
  expected_epoch: 3,
});

describe("live pre-turn and dry-run caller parity", () => {
  const cases: readonly { readonly label: string; readonly ctx: ClaimedTurnContext; readonly rawCell: CellRow | null }[] = [
    { label: "clean", ctx: turnCtx({}), rawCell: null },
    { label: "revoked", ctx: turnCtx({ permit: { revoked: true } }), rawCell: null },
    { label: "missing right", ctx: turnCtx({ permit: { rights: [] } }), rawCell: null },
    { label: "taint", ctx: turnCtx({ routing: { signalTaint: "untrusted" } }), rawCell: null },
    { label: "scope", ctx: turnCtx({ permit: { scopeKey: "tenant_other" } }), rawCell: null },
    {
      label: "quarantined",
      ctx: turnCtx({ cell: { quarantined: true } }),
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
        turnCtx: ctx,
        signal: signalRow({ taint: ctx.routing.signalTaint }),
        rawCell,
        actualViewFenceSha256: null,
        nowMs: NOW,
      });
      const live = thrown(() => assertPreTurnPermitCore(ctx, signalRow({ taint: ctx.routing.signalTaint }), NOW));
      if (dry.length === 0) {
        expect(`${label}:${live.code}`).toBe(`${label}:NO_ERROR`);
      } else {
        expect(`${label}:${live.code}`).toBe(`${label}:${dry[0]}`);
      }
    }
  });

  test("dry-run fence denial matches live fence stage code", () => {
    const ctx = turnCtx({});
    const viewFence = { view_id: "ledger_queue", params: {}, expected_result_sha256: "expected_sha" };
    const dry = evaluateDryRunWouldDenyCore({
      input: { ...dryInput(ctx), expected_epoch: 2, view_fence: viewFence },
      adm: admissionCtx(ctx),
      turnCtx: ctx,
      signal: signalRow({}),
      rawCell: null,
      actualViewFenceSha256: "actual_sha",
      nowMs: NOW,
    });
    expect(dry).toEqual([DiagCode.E_STALE_FENCE, DiagCode.E_CAS_DRIFT]);
    const liveEpoch = evaluateAdmissionFenceCore({
      kind: "epoch",
      expectedEpoch: 2,
      liveEpoch: ctx.fence.liveEpoch,
      targetKey: "ledger.append",
      fenceCols: [],
    });
    const liveView = evaluateAdmissionFenceCore({ kind: "view", viewFence, actualResultSha256: "actual_sha" });
    expect([liveEpoch?.code, liveView?.code]).toEqual([...dry]);
    expect(
      evaluateAdmissionFenceCore({ kind: "epoch", expectedEpoch: 3, liveEpoch: 3, targetKey: "ledger.append", fenceCols: [] }),
    ).toBeNull();
    expect(evaluateAdmissionFenceCore({ kind: "view", viewFence, actualResultSha256: "expected_sha" })).toBeNull();
    expect(evaluateAdmissionFenceCore({ kind: "view", viewFence: null, actualResultSha256: null })).toBeNull();
  });
});
