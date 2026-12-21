import type { SchemaDef } from "@capcli/protocol";
import { cell, s } from "@capcli/sdk";
import { fraudRefundFixture, highValueApprovalFixture, v1CheckoutFixture } from "./fixtures/turns";
import {
  type EscrowOrderState,
  captureCommitEffects,
  failAndReleaseEffects,
  fraudFlaggedEffects,
  nextTurnMeta,
  upcastV1Checkout,
  upcastV1State,
} from "./src/logic";
import { approvalReason, captureIntentEffects, checkoutEffects, createIntentEffects } from "./src/saga";
import {
  stewardApprovedSchema as approvedSchema,
  stripeCapturedSchema as capturedSchema,
  checkoutSubmittedSchema as checkoutSchema,
  checkoutSubmittedV1Schema as checkoutV1Schema,
  stripeIntentReadySchema as intentSchema,
  reconcileWebhookSchema as reconcileSchema,
  ledgerReservedSchema as reservedSchema,
  escrowStateSchema as stateSchema,
  escrowStateV1Schema as stateV1Schema,
  stripeTerminalReplySchema as terminalSchema,
  sagaTimeoutSchema as timeoutSchema,
  stripeWebhookCapturedSchema as webhookSchema,
} from "./src/schemas";

const str: SchemaDef<string> = s.string();
const fraudSchema = s.object({ order_id: str, reason: str });
const tr = (to: string, froms: readonly string[]) => froms.map((from) => [from, to] as const);
const pr = (from: string, tos: readonly string[]) => tos.map((to) => [from, to] as const);
const clean = { requireClean: true } as const;
const unclean = { requireClean: false } as const;

export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("escrow_order")
  .doc("Escrow")
  .partitioned("order_id")
  .limits({ turnBudget: 14 })
  .state(stateSchema, (st) => st.index(["status", "buyer.account_id"]).upcast(1, stateV1Schema, upcastV1State))
  .rights([
    ...(["create_intent", "capture", "cancel_intent", "refund"] as const).map((op) => `io:stripe.${op}` as const),
    ...(["reserve", "commit", "release", "refund"] as const).map((op) => `emit:ledger.${op}` as const),
    "emit:topic.escrow_event",
    "view:*",
  ])
  .messages({
    checkout_submitted: {
      schema: checkoutSchema,
      prefetch: { risk: ["buyer_risk_profile", (p: { buyer_account_id: string }) => ({ account_id: p.buyer_account_id })] },
      ...clean,
      transitions: [["null", "awaiting_payment"]],
      upcast: (u) => u.from(1, checkoutV1Schema, upcastV1Checkout),
    },
    ledger_reserved: {
      schema: reservedSchema,
      ...clean,
      transitions: pr("awaiting_payment", ["reserved", "failed"]),
    },
    stripe_intent_ready: {
      schema: intentSchema,
      prefetch: {
        risk: ["buyer_risk_profile", (_p: unknown, state: EscrowOrderState | null) => ({ account_id: state?.buyer.account_id ?? "*" })],
        policy: ["risk_policy_current", () => ({})],
      },
      ...unclean,
      transitions: pr("reserved", ["awaiting_approval", "reserved", "failed"]),
    },
    steward_approved: {
      schema: approvedSchema,
      ...clean,
      requireRight: "approve:escrow.high_value",
      transitions: pr("awaiting_approval", ["reserved", "failed"]),
    },
    stripe_captured: {
      schema: capturedSchema,
      ...unclean,
      transitions: [...pr("reserved", ["captured", "failed"]), ["webhook_received", "webhook_received"]],
    },
    stripe_webhook_captured: {
      schema: webhookSchema,
      ...unclean,
      transitions: [["reserved", "webhook_received"]],
    },
    reconcile_webhook: {
      schema: reconcileSchema,
      ...clean,
      transitions: pr("webhook_received", ["captured", "failed"]),
    },
    stripe_terminal_reply: { schema: terminalSchema, ...unclean, transitions: [] },
    saga_timeout: {
      schema: timeoutSchema,
      ...clean,
      transitions: tr("failed", ["awaiting_payment", "reserved", "awaiting_approval"]),
    },
    fraud_flagged: {
      schema: fraudSchema,
      ...clean,
      requireRight: "approve:escrow.fraud",
      transitions: tr("disputed", ["awaiting_payment", "reserved", "awaiting_approval", "webhook_received", "captured"]),
    },
  })
  .handlers({
    checkout_submitted: ({ state, payload, views, ctx }) =>
      checkoutEffects(
        ctx,
        state,
        payload,
        views.risk.items.find((r) => r["account_id"] === payload.buyer_account_id),
        views.risk.fence(),
      ),
    ledger_reserved: ({ state, payload, ctx }) => {
      if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
      if (state.status !== "awaiting_payment") return [];
      if (!payload.ok) {
        return [
          ctx.cancelSelfCorr(state.meta.last_corr_id),
          ctx.mutate({ ...state, status: "failed", meta: nextTurnMeta(state) }),
          ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "rejected" }),
        ];
      }
      return [
        ctx.mutate({ ...state, status: "reserved", meta: nextTurnMeta(state) }),
        ...createIntentEffects(ctx, state.escrow.gross_cents),
      ];
    },
    stripe_intent_ready: ({ state, payload, views, ctx }) => {
      if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
      if (state.status !== "reserved" || state.escrow.psp_intent_id.length > 0) return [];
      const meta = nextTurnMeta(state);
      if (!payload.ok || !payload.data?.id) return failAndReleaseEffects(ctx, state);
      const escrow = { ...state.escrow, psp_intent_id: payload.data.id };
      const reason = approvalReason(
        views.policy?.items[0],
        views.risk.items.find((r) => r["account_id"] === state.buyer.account_id),
        escrow.gross_cents,
      );
      if (reason !== null) {
        const gateId = ctx.uuid();
        return [
          ctx.mutate({ ...state, status: "awaiting_approval", escrow, approval_gate: { gate_id: gateId, reason }, meta }),
          ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "steward_approval_needed", gate_id: gateId }),
          ctx.awaitTimeout("saga", 86_400_000, ctx.self("saga_timeout"), { phase: "approval" }),
        ];
      }
      return [ctx.mutate({ ...state, escrow, meta }), ...captureIntentEffects(ctx, escrow)];
    },
    steward_approved: ({ state, payload, ctx }) => {
      if (!state?.escrow || state.status !== "awaiting_approval" || !state.approval_gate) return [ctx.fail("invalid_approval_state")];
      if (payload.gate_id !== state.approval_gate.gate_id) return [ctx.fail("gate_id_mismatch")];
      const meta = nextTurnMeta(state);
      if (payload.decision === "reject") return failAndReleaseEffects(ctx, state, "rejected");
      return [ctx.mutate({ ...state, status: "reserved", approval_gate: null, meta }), ...captureIntentEffects(ctx, state.escrow)];
    },
    stripe_captured: ({ state, payload, ctx }) => {
      if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
      if (["webhook_received", "captured", "disputed", "failed"].includes(state.status)) return [];
      if (!payload.ok || payload.data?.status !== "succeeded") return failAndReleaseEffects(ctx, state);
      return captureCommitEffects(ctx, state, state.escrow, "order_captured");
    },
    stripe_webhook_captured: ({ state, payload, ctx }) => {
      if (!state?.escrow) return [ctx.fail("orphan_webhook")];
      if (payload.order_id !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
      if (["webhook_received", "captured"].includes(state.status)) return [];
      if (state.status !== "reserved") return [ctx.fail("invalid_webhook_state")];
      if (!state.escrow.psp_intent_id || payload.psp_intent_id !== state.escrow.psp_intent_id) {
        return [ctx.fail("intent_mismatch")];
      }
      if (ctx.taint === "untrusted" && Math.abs(ctx.ts - payload.webhook_ts * 1000) > 300_000) {
        return [ctx.fail("webhook_replay_window")];
      }
      if (payload.captured_cents !== state.escrow.gross_cents) return [ctx.fail("webhook_amount_mismatch")];
      return [
        ctx.cancelSelfCorr(state.meta.last_corr_id),
        ctx.mutate({ ...state, status: "webhook_received", approval_gate: null, meta: nextTurnMeta(state) }),
      ];
    },
    reconcile_webhook: ({ state, payload, ctx }) => {
      if (!state?.escrow || state.status !== "webhook_received") return [ctx.fail("invalid_reconcile_state")];
      if (payload.psp_intent_id !== state.escrow.psp_intent_id) return [ctx.fail("intent_mismatch")];
      if (payload.decision === "release") return failAndReleaseEffects(ctx, state);
      return captureCommitEffects(ctx, state, state.escrow, "webhook_captured_committed");
    },
    stripe_terminal_reply: ({ payload, ctx }) => (!payload.ok ? [ctx.fail(payload.error_code ?? "stripe_failed")] : []),
    fraud_flagged: ({ state, payload, ctx }) => fraudFlaggedEffects(ctx, state, payload.order_id),
    saga_timeout: ({ state, payload, ctx }) =>
      !state || ["captured", "failed", "disputed", "webhook_received"].includes(state.status)
        ? []
        : failAndReleaseEffects(ctx, state, `timeout_${payload.phase}`),
  })
  .subscribes({
    "topic.fraud_flagged": {
      schema: fraudSchema,
      ...clean,
      handle: ({ state, payload, ctx }) => fraudFlaggedEffects(ctx, state, payload.order_id),
    },
  })
  .fixtures((f) => [f.turn(highValueApprovalFixture()), f.turn(v1CheckoutFixture()), f.turn(fraudRefundFixture())])
  .build();
