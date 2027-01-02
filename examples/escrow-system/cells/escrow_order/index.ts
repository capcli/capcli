import type { CellTurnHandlerArgs, EffectLike, JcsObject } from "@capcli/protocol";
import type { CellMessages, EmptyViews } from "@capcli/sdk";
import { bind, cell } from "@capcli/sdk";
import { fraudRefundFixture, highValueApprovalFixture, v1CheckoutFixture } from "./fixtures/turns.core.js";
import {
  type BuyerRiskRow,
  type EscrowDetails,
  type EscrowOrderCtx,
  type EscrowOrderState,
  type EscrowStatus,
  approvalReason,
  captureCommitEffects,
  escrowEvent,
  failAndReleaseEffects,
  failWith,
  fraudFlaggedEffects,
  isTerminalStatus,
  nextState,
  readBuyerRisk,
  readRiskPolicy,
  upcastV1Checkout,
  upcastV1State,
} from "./src/logic.core.js";
import { captureIntentEffects, checkoutEffects, createIntentEffects } from "./src/saga.core.js";
import {
  checkoutSubmittedSchema,
  checkoutSubmittedV1Schema,
  escrowStateSchema,
  escrowStateV1Schema,
  fraudFlaggedSchema,
  ledgerReservedSchema,
  reconcileWebhookSchema,
  sagaTimeoutSchema,
  stewardApprovedSchema,
  stripeCapturedSchema,
  stripeIntentReadySchema,
  stripeTerminalReplySchema,
  stripeWebhookCapturedSchema,
} from "./src/schemas.core.js";

type TransitionState = "null" | EscrowStatus;
const tr = (to: EscrowStatus, froms: readonly TransitionState[]) => froms.map((from) => [from, to] as const);
const pr = (from: TransitionState, tos: readonly EscrowStatus[]) => tos.map((to) => [from, to] as const);
const msg = <TSchema, TExtra extends object>(
  schema: TSchema,
  require_clean: boolean,
  transitions: readonly (readonly [string, string])[],
  extra?: TExtra,
) => ({ schema, require_clean, transitions, ...extra });
const findBuyerRisk = (items: readonly JcsObject[], accountId: string): BuyerRiskRow | undefined =>
  items.map((r) => readBuyerRisk(r)).find((r) => r?.account_id === accountId);
type FraudArgs = CellTurnHandlerArgs<
  "partitioned",
  EscrowOrderState,
  CellMessages["escrow_order.fraud_flagged"],
  EmptyViews,
  EscrowOrderCtx
>;
const fraudHandler = ({ state, payload, ctx }: FraudArgs) => fraudFlaggedEffects(ctx, state, payload.order_id);
const webhookInvalid = (
  ctx: EscrowOrderCtx,
  state: EscrowOrderState,
  escrow: EscrowDetails,
  payload: CellMessages["escrow_order.stripe_webhook_captured"],
): string | null =>
  state.status !== "reserved"
    ? "invalid_webhook_state"
    : !escrow.psp_intent_id || payload.psp_intent_id !== escrow.psp_intent_id
      ? "intent_mismatch"
      : ctx.taint === "untrusted" && Math.abs(ctx.ts - payload.webhook_ts * 1000) > 300_000
        ? "webhook_replay_window"
        : payload.captured_cents !== escrow.gross_cents
          ? "webhook_amount_mismatch"
          : null;

const withEscrow = <TArgs extends { readonly state: EscrowOrderState | null; readonly ctx: EscrowOrderCtx }>(
  args: TArgs,
  missing: string,
  run: (state: EscrowOrderState, escrow: EscrowDetails, args: TArgs) => readonly EffectLike[],
): readonly EffectLike[] => {
  const escrow = args.state?.escrow;
  return escrow && args.state ? run(args.state, escrow, args) : failWith(args.ctx, missing);
};

export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("escrow_order")
  .doc("Escrow saga with approval gate")
  .summary("Escrow saga")
  .partitioned("order_id")
  .state(escrowStateSchema, (st) => st.index(["status", "buyer.account_id"]).upcast(1, escrowStateV1Schema, upcastV1State))
  .limits({ turn_budget_ceiling: 14 })
  .rights([
    "io:stripe.create_intent",
    "io:stripe.capture",
    "io:stripe.cancel_intent",
    "io:stripe.refund",
    "emit:ledger.reserve",
    "emit:ledger.commit",
    "emit:ledger.release",
    "emit:ledger.refund",
    "emit:topic.escrow_event",
    "view:buyer_risk_profile",
    "view:risk_policy_current",
  ])
  .messages({
    checkout_submitted: {
      schema: checkoutSubmittedSchema,
      prefetch: { risk: ["buyer_risk_profile", { account_id: bind.payload("buyer_account_id") }] },
      require_clean: true,
      transitions: [
        ["null", "awaiting_payment"],
        ["awaiting_payment", "awaiting_payment"],
        ["reserved", "reserved"],
      ],
      upcast: (u) => u.from(1, checkoutSubmittedV1Schema, upcastV1Checkout),
    },
    ledger_reserved: msg(ledgerReservedSchema, true, pr("awaiting_payment", ["reserved", "failed"])),
    stripe_intent_ready: {
      schema: stripeIntentReadySchema,
      prefetch: {
        risk: ["buyer_risk_profile", { account_id: bind.state("buyer.account_id", "") }],
        policy: ["risk_policy_current", {}],
      },
      require_clean: false,
      transitions: pr("reserved", ["awaiting_approval", "failed"]),
    },
    steward_approved: msg(stewardApprovedSchema, true, pr("awaiting_approval", ["reserved", "failed"]), {
      require_right: "approve:escrow.high_value",
    }),
    stripe_captured: msg(stripeCapturedSchema, false, [
      ...pr("reserved", ["captured", "failed"]),
      ["webhook_received", "webhook_received"],
    ]),
    stripe_webhook_captured: msg(stripeWebhookCapturedSchema, false, [["reserved", "webhook_received"]]),
    reconcile_webhook: msg(reconcileWebhookSchema, true, pr("webhook_received", ["captured", "failed"])),
    stripe_terminal_reply: msg(stripeTerminalReplySchema, false, []),
    saga_timeout: msg(sagaTimeoutSchema, true, tr("failed", ["awaiting_payment", "reserved", "awaiting_approval"])),
    fraud_flagged: msg(
      fraudFlaggedSchema,
      true,
      tr("disputed", ["awaiting_payment", "reserved", "awaiting_approval", "webhook_received", "captured"]),
      { require_right: "approve:escrow.fraud" },
    ),
  })
  .handlers({
    checkout_submitted: ({ state, payload, views, ctx }) =>
      checkoutEffects(ctx, state, payload, findBuyerRisk(views.risk.items, payload.buyer_account_id), views.risk.fence()),
    ledger_reserved: (args) =>
      withEscrow(args, "missing_escrow_state", (state, escrow, { payload, ctx }) => {
        if (state.status !== "awaiting_payment") return [];
        if (!payload.ok)
          return [ctx.cancelSelfCorr(state.meta.last_corr_id), ctx.mutate(nextState(state, "failed")), escrowEvent(ctx, state, "rejected")];
        return [ctx.mutate(nextState(state, "reserved")), ...createIntentEffects(ctx, escrow.gross_cents)];
      }),
    stripe_intent_ready: (args) =>
      withEscrow(args, "missing_escrow_state", (state, prior, { payload, views, ctx }) => {
        if (state.status !== "reserved" || prior.psp_intent_id.length > 0) return [];
        if (!payload.ok || !payload.data.id) return failAndReleaseEffects(ctx, state);
        const escrow = { ...prior, psp_intent_id: payload.data.id };
        const reason = approvalReason(
          readRiskPolicy(views.policy?.items[0]),
          findBuyerRisk(views.risk.items, state.buyer.account_id),
          escrow.gross_cents,
        );
        if (reason !== null) {
          const gateId = ctx.uuid();
          return [
            ctx.mutate(nextState(state, "awaiting_approval", { escrow, approval_gate: { gate_id: gateId, reason } })),
            escrowEvent(ctx, state, "steward_approval_needed", gateId),
            ctx.awaitTimeout("saga", 86_400_000, ctx.self("saga_timeout"), { phase: "approval" }),
          ];
        }
        return [ctx.mutate(nextState(state, "reserved", { escrow })), ...captureIntentEffects(ctx, escrow)];
      }),
    steward_approved: ({ state, payload, ctx }) => {
      const escrow = state?.escrow;
      const gate = state?.approval_gate;
      if (!escrow || state.status !== "awaiting_approval" || !gate) return failWith(ctx, "invalid_approval_state");
      if (payload.gate_id !== gate.gate_id) return failWith(ctx, "gate_id_mismatch");
      if (payload.decision === "reject") return failAndReleaseEffects(ctx, state, "rejected");
      return [ctx.mutate(nextState(state, "reserved", { approval_gate: null })), ...captureIntentEffects(ctx, escrow)];
    },
    stripe_captured: (args) =>
      withEscrow(args, "missing_escrow_state", (state, escrow, { payload, ctx }) => {
        if (isTerminalStatus(state.status) || state.status === "webhook_received") return [];
        if (!payload.ok || payload.data.status !== "succeeded") return failAndReleaseEffects(ctx, state);
        return captureCommitEffects(ctx, state, escrow, "order_captured");
      }),
    stripe_webhook_captured: (args) =>
      withEscrow(args, "orphan_webhook", (state, escrow, { payload, ctx }) => {
        if (payload.order_id !== ctx.partition_key) return failWith(ctx, "partition_key_mismatch");
        if (state.status === "webhook_received" || state.status === "captured") return [];
        const invalid = webhookInvalid(ctx, state, escrow, payload);
        if (invalid !== null) return failWith(ctx, invalid);
        return [ctx.cancelSelfCorr(state.meta.last_corr_id), ctx.mutate(nextState(state, "webhook_received", { approval_gate: null }))];
      }),
    reconcile_webhook: ({ state, payload, ctx }) => {
      const escrow = state?.escrow;
      if (!escrow || state.status !== "webhook_received") return failWith(ctx, "invalid_reconcile_state");
      if (payload.psp_intent_id !== escrow.psp_intent_id) return failWith(ctx, "intent_mismatch");
      if (payload.decision === "release") return failAndReleaseEffects(ctx, state);
      return captureCommitEffects(ctx, state, escrow, "webhook_captured_committed");
    },
    stripe_terminal_reply: ({ payload, ctx }) => (!payload.ok ? failWith(ctx, payload.error_code) : []),
    fraud_flagged: fraudHandler,
    saga_timeout: ({ state, payload, ctx }) =>
      !state || isTerminalStatus(state.status) || state.status === "webhook_received"
        ? []
        : failAndReleaseEffects(ctx, state, `timeout_${payload.phase}`),
  })
  .subscribes({
    "topic.fraud_flagged": {
      schema: fraudFlaggedSchema,
      require_clean: true,
      handle: fraudHandler,
    },
  })
  .fixtures((f) => [f.turn(highValueApprovalFixture()), f.turn<"checkout_submitted", 1>(v1CheckoutFixture()), f.turn(fraudRefundFixture())])
  .build();
