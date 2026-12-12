import { cell, s } from "@capcli/sdk";
import { isValidWebhookReplayWindow } from "../../lib/escrow_math";
import { highValueApprovalFixture, v1CheckoutFixture } from "./fixtures/turns";
import {
  buildInitialEscrowState,
  captureCommitEffects,
  failedEscrowState,
  nextTurnMeta,
  sagaTimeoutOpts,
  upcastV1Checkout,
  upcastV1State,
} from "./src/logic";
import {
  checkoutSubmittedSchema,
  checkoutSubmittedV1Schema,
  escrowStateSchema,
  escrowStateV1Schema,
  ledgerReservedSchema,
  reconcileWebhookSchema,
  sagaTimeoutSchema,
  stewardApprovedSchema,
  stripeCapturedSchema,
  stripeIntentReadySchema,
  stripeRefundedSchema,
  stripeWebhookCapturedSchema,
} from "./src/schemas";

export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("escrow_order")
  .doc("Durable multi-step escrow order saga with human high-value gate")
  .partitioned("order_id", { lifecycle: "ephemeral", ttlMs: 90 * 86_400_000 })
  .limits({ turnBudget: 14, wireBytes: 262_144, onMaxAttempts: "pause" })
  .state(escrowStateSchema, (st) => st.index(["status", "buyer.account_id"]).upcast(1, escrowStateV1Schema, upcastV1State))
  .rights([
    "io:stripe.create_intent",
    "io:stripe.capture",
    "io:stripe.refund",
    "send:ledger.reserve",
    "send:ledger.commit",
    "send:ledger.release",
    "send:topic.escrow_event",
  ])
  .messages({
    checkout_submitted: {
      schema: checkoutSubmittedSchema,
      prefetch: { risk: ["buyer_risk_profile", (p) => ({ account_id: p.buyer_account_id })] },
      requireClean: true,
      transitions: [["null", "awaiting_payment"]],
      upcast: (u) => u.from(1, checkoutSubmittedV1Schema, upcastV1Checkout),
    },
    ledger_reserved: {
      schema: ledgerReservedSchema,
      requireClean: true,
      transitions: [
        ["awaiting_payment", "reserved"],
        ["awaiting_payment", "failed"],
      ],
    },
    stripe_intent_ready: {
      schema: stripeIntentReadySchema,
      prefetch: { risk: ["buyer_risk_profile", (_p, state) => ({ account_id: state?.buyer.account_id ?? "*" })] },
      requireClean: true,
      transitions: [
        ["reserved", "awaiting_approval"],
        ["reserved", "reserved"],
        ["reserved", "failed"],
      ],
    },
    steward_approved: {
      schema: stewardApprovedSchema,
      requireClean: true,
      requireRight: "approve:escrow.high_value",
      transitions: [
        ["awaiting_approval", "reserved"],
        ["awaiting_approval", "failed"],
      ],
    },
    stripe_captured: {
      schema: stripeCapturedSchema,
      requireClean: true,
      transitions: [
        ["reserved", "captured"],
        ["reserved", "failed"],
        ["webhook_received", "webhook_received"],
      ],
    },
    stripe_webhook_captured: {
      schema: stripeWebhookCapturedSchema,
      requireClean: false,
      transitions: [["reserved", "webhook_received"]],
    },
    reconcile_webhook: {
      schema: reconcileWebhookSchema,
      requireClean: true,
      transitions: [
        ["webhook_received", "captured"],
        ["webhook_received", "failed"],
      ],
    },
    stripe_refunded: { schema: stripeRefundedSchema, requireClean: true, transitions: [] },
    saga_timeout: {
      schema: sagaTimeoutSchema,
      requireClean: true,
      transitions: [
        ["awaiting_payment", "failed"],
        ["reserved", "failed"],
        ["awaiting_approval", "failed"],
      ],
    },
  })
  .handlers({
    checkout_submitted: ({ state, payload, views, ctx }) => {
      if (state !== null) return [ctx.fail("duplicate_checkout_init")];
      if (views.risk.items[0]?.blocked === 1) return [ctx.fail("buyer_risk_blocked")];
      return [
        ctx.mutate(buildInitialEscrowState(payload, ctx.corrId)),
        ctx.awaitSend(
          "ledger.reserve",
          { order_id: payload.order_id, amount_cents: payload.gross_cents },
          {
            ...sagaTimeoutOpts(ctx.self("ledger_reserved"), ctx.self("saga_timeout"), "reserve", 30_000),
            precondition: { view_fence: views.risk.fence() },
          },
        ),
      ];
    },
    ledger_reserved: ({ state, payload, ctx }) => {
      if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
      if (!payload.ok) {
        return [
          ctx.mutate({ ...state, status: "failed", meta: nextTurnMeta(state) }),
          ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "reserve_rejected" }),
        ];
      }
      const intentOpts = sagaTimeoutOpts(ctx.self("stripe_intent_ready"), ctx.self("saga_timeout"), "intent");
      return [
        ctx.mutate({ ...state, status: "reserved", meta: nextTurnMeta(state) }),
        ctx.awaitIo("stripe", "create_intent", { amount: state.escrow.gross_cents, currency: "USD" }, intentOpts),
      ];
    },
    stripe_intent_ready: ({ state, payload, views, ctx }) => {
      if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
      const meta = nextTurnMeta(state);
      if (!payload.ok || !payload.data?.id) {
        return [ctx.mutate({ ...state, status: "failed", meta }), ctx.send("ledger.release", { order_id: ctx.partitionKey })];
      }
      const escrow = { ...state.escrow, psp_intent_id: payload.data.id };
      const highValue = escrow.gross_cents >= 100_000;
      const flagged = views.risk.items[0]?.manual_review === 1;
      if (highValue || flagged) {
        const gateId = ctx.uuid();
        return [
          ctx.mutate({
            ...state,
            status: "awaiting_approval",
            escrow,
            approval_gate: { gate_id: gateId, reason: highValue ? "high_value" : "risk_flag" },
            meta,
          }),
          ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "steward_approval_needed", gate_id: gateId }),
          ctx.awaitTimeout("saga", 86_400_000, ctx.self("saga_timeout"), { phase: "approval" }),
        ];
      }
      const captureOpts = sagaTimeoutOpts(ctx.self("stripe_captured"), ctx.self("saga_timeout"), "capture");
      return [
        ctx.mutate({ ...state, escrow, meta }),
        ctx.awaitIo("stripe", "capture", { id: payload.data.id, amount_to_capture: escrow.gross_cents }, captureOpts),
      ];
    },
    steward_approved: ({ state, payload, ctx }) => {
      if (!state?.escrow || state.status !== "awaiting_approval" || !state.approval_gate) return [ctx.fail("invalid_approval_state")];
      if (payload.gate_id !== state.approval_gate.gate_id) return [ctx.fail("gate_id_mismatch")];
      const meta = nextTurnMeta(state);
      if (payload.decision === "reject") {
        return [
          ctx.mutate({ ...state, status: "failed", approval_gate: null, meta }),
          ctx.send("ledger.release", { order_id: ctx.partitionKey }),
          ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "approval_rejected" }),
        ];
      }
      return [
        ctx.mutate({ ...state, status: "reserved", approval_gate: null, meta }),
        ctx.awaitIo(
          "stripe",
          "capture",
          { id: state.escrow.psp_intent_id, amount_to_capture: state.escrow.gross_cents },
          sagaTimeoutOpts(ctx.self("stripe_captured"), ctx.self("saga_timeout"), "capture"),
        ),
      ];
    },
    stripe_captured: ({ state, payload, ctx }) => {
      if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
      if (state.status === "webhook_received") return [];
      if (!payload.ok || payload.data?.status !== "succeeded") {
        return [ctx.mutate(failedEscrowState(state)), ctx.send("ledger.release", { order_id: ctx.partitionKey })];
      }
      return captureCommitEffects(ctx, state, state.escrow, "order_captured");
    },
    stripe_webhook_captured: ({ state, payload, ctx }) => {
      if (!state?.escrow) return [ctx.fail("orphan_webhook")];
      if (state.status !== "reserved") return [ctx.fail("invalid_webhook_state")];
      if (
        ctx.taint === "untrusted" &&
        !isValidWebhookReplayWindow(payload.webhook_ts * 1000, ctx.ts, state.escrow.psp_intent_id, payload.psp_intent_id)
      ) {
        return [ctx.fail("untrusted_webhook_mismatch")];
      }
      if (payload.captured_cents !== state.escrow.gross_cents) return [ctx.fail("webhook_amount_mismatch")];
      return [ctx.mutate({ ...state, status: "webhook_received", approval_gate: null, meta: nextTurnMeta(state) })];
    },
    reconcile_webhook: ({ state, payload, ctx }) => {
      if (!state?.escrow || state.status !== "webhook_received") return [ctx.fail("invalid_reconcile_state")];
      if (payload.psp_intent_id !== state.escrow.psp_intent_id) return [ctx.fail("intent_mismatch")];
      if (payload.decision === "release") {
        return [ctx.mutate(failedEscrowState(state)), ctx.send("ledger.release", { order_id: ctx.partitionKey })];
      }
      return captureCommitEffects(ctx, state, state.escrow, "webhook_captured_committed");
    },
    stripe_refunded: ({ payload, ctx }) => (!payload.ok ? [ctx.fail(payload.error_code ?? "stripe_refund_failed")] : []),
    saga_timeout: ({ state, payload, ctx }) => {
      if (!state || state.status === "captured" || state.status === "failed") return [];
      return [
        ctx.mutate({ ...state, status: "failed", approval_gate: null, meta: nextTurnMeta(state) }),
        ctx.send("ledger.release", { order_id: ctx.partitionKey }),
        ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: `timeout_${payload.phase}` }),
      ];
    },
  })
  .subscribes({
    "topic.fraud_flagged": {
      schema: s.object({}),
      handle: ({ state, ctx }) => {
        if (!state?.escrow || state.status === "failed") return [];
        return [
          ctx.cancelSelfCorr(state.meta.last_corr_id),
          ctx.mutate({ ...state, status: "disputed", approval_gate: null, meta: nextTurnMeta(state) }),
          state.escrow.psp_intent_id
            ? ctx.io("stripe", "refund", { payment_intent: state.escrow.psp_intent_id }, ctx.self("stripe_refunded"))
            : false,
          ctx.send("ledger.release", { order_id: ctx.partitionKey }),
        ];
      },
    },
  })
  .fixtures((f) => [f.turn(highValueApprovalFixture), f.turn(v1CheckoutFixture)])
  .build();
