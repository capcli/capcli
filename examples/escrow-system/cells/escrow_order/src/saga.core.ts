import type { Effect, Int, SignalPrecondition } from "@capcli/protocol";
import type { CellMessages, IoOperations } from "@capcli/sdk";
import { computePlatformSplits, isValidCheckoutBuyer, isValidMerchantSplits } from "../../../lib/escrow_math.core.js";
import {
  type BuyerRiskRow,
  type CheckoutPayload,
  type EscrowBaseCtx,
  type EscrowDetails,
  type EscrowOrderState,
  type RiskPolicyRow,
  type SagaPhase,
  buildInitialEscrowState,
  isParkedStatus,
  nextTurnMeta,
} from "./logic.core.js";

export interface SagaOpts<TReply extends string> {
  replyTo: TReply;
  timeoutSlot: "saga";
  timeoutMs: number;
  onTimeout: "escrow_order.saga_timeout";
  timeoutPayload: CellMessages["escrow_order.saga_timeout"];
}

export const sagaTimeoutOpts = <TReply extends `escrow_order.${string}`>(
  replyTo: TReply,
  onTimeout: "escrow_order.saga_timeout",
  phase: SagaPhase,
  timeoutMs = 20_000,
): SagaOpts<TReply> => ({ replyTo, timeoutSlot: "saga", timeoutMs, onTimeout, timeoutPayload: { phase } });

export interface SagaCtx extends EscrowBaseCtx {
  awaitIo(
    resourceId: "stripe",
    op: "create_intent",
    request: IoOperations["stripe"]["create_intent"]["req"],
    opts: SagaOpts<"escrow_order.stripe_intent_ready">,
  ): readonly Effect[];
  awaitIo(
    resourceId: "stripe",
    op: "capture",
    request: IoOperations["stripe"]["capture"]["req"],
    opts: SagaOpts<"escrow_order.stripe_captured">,
  ): readonly Effect[];
  awaitSend(
    target: "ledger.reserve",
    payload: CellMessages["ledger.reserve"],
    opts: SagaOpts<"escrow_order.ledger_reserved"> & { precondition?: SignalPrecondition | undefined },
  ): readonly Effect[];
}

export function reserveLedgerEffects(ctx: SagaCtx, orderId: string, gross: Int, precondition?: SignalPrecondition): readonly Effect[] {
  return ctx.awaitSend(
    "ledger.reserve",
    { order_id: orderId, amount_cents: gross },
    {
      ...sagaTimeoutOpts(ctx.self("ledger_reserved"), ctx.self("saga_timeout"), "reserve", 30_000),
      precondition,
    },
  );
}

export function createIntentEffects(ctx: SagaCtx, gross: Int): readonly Effect[] {
  return ctx.awaitIo(
    "stripe",
    "create_intent",
    { amount: gross, currency: "USD" },
    sagaTimeoutOpts(ctx.self("stripe_intent_ready"), ctx.self("saga_timeout"), "intent"),
  );
}

export function captureIntentEffects(ctx: SagaCtx, escrow: EscrowDetails): readonly Effect[] {
  return ctx.awaitIo(
    "stripe",
    "capture",
    { id: escrow.psp_intent_id, amount_to_capture: escrow.gross_cents },
    sagaTimeoutOpts(ctx.self("stripe_captured"), ctx.self("saga_timeout"), "capture"),
  );
}

const redriveCheckoutEffects = (ctx: SagaCtx, state: EscrowOrderState, payload: CheckoutPayload): readonly Effect[] => {
  if (state.escrow === null || state.status === "awaiting_payment") return reserveLedgerEffects(ctx, payload.order_id, payload.gross_cents);
  return state.escrow.psp_intent_id.length === 0
    ? createIntentEffects(ctx, state.escrow.gross_cents)
    : captureIntentEffects(ctx, state.escrow);
};

const sameSplitsOf = (state: EscrowOrderState, payload: CheckoutPayload): boolean => {
  const splits = computePlatformSplits(payload.gross_cents, payload.merchants);
  const escrow = state.escrow;
  if (escrow === null || escrow.splits.length !== splits.length) return false;
  return escrow.splits.every((sp, i) => sp.merchant_id === splits.at(i)?.merchant_id && sp.share_cents === splits.at(i)?.share_cents);
};

const sameCheckoutTerms = (state: EscrowOrderState, payload: CheckoutPayload): boolean => {
  const escrow = state.escrow;
  if (escrow === null) return false;
  const sameSplits = sameSplitsOf(state, payload);
  const sameBuyer =
    state.buyer.account_id === payload.buyer_account_id &&
    state.buyer.email === payload.buyer_email &&
    state.buyer.tax_ref === payload.buyer_tax_ref;
  return sameBuyer && escrow.gross_cents === payload.gross_cents && escrow.receipt_blob === payload.invoice_pdf_blob && sameSplits;
};

const resumeCheckoutEffects = (ctx: SagaCtx, state: EscrowOrderState, payload: CheckoutPayload): readonly Effect[] => {
  const terminal = state.status === "failed" || state.status === "disputed";
  if (state.escrow === null || terminal) return [ctx.fail("duplicate_checkout_init")];
  if (!sameCheckoutTerms(state, payload)) return [ctx.fail("checkout_terms_changed")];
  if (state.status === "captured")
    return [ctx.send("ledger.commit", { order_id: ctx.partitionKey, settled_cents: state.escrow.gross_cents })];
  if (isParkedStatus(state.status)) return [];
  return [
    ctx.cancelSelfCorr(state.meta.last_corr_id),
    ctx.mutate({ ...state, meta: nextTurnMeta(state, ctx.corrId) }),
    ...redriveCheckoutEffects(ctx, state, payload),
  ];
};

export function checkoutEffects(
  ctx: SagaCtx,
  state: EscrowOrderState | null,
  payload: CheckoutPayload,
  risk: BuyerRiskRow | undefined,
  fence: SignalPrecondition["view_fence"],
): readonly Effect[] {
  if (payload.order_id !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
  if (payload.gross_cents <= 0 || !isValidMerchantSplits(payload.merchants)) return [ctx.fail("invalid_checkout_amounts")];
  if (!isValidCheckoutBuyer(payload.buyer_account_id, payload.buyer_email, payload.buyer_tax_ref))
    return [ctx.fail("invalid_checkout_input")];
  if (state !== null) return resumeCheckoutEffects(ctx, state, payload);
  if (risk === undefined) return [ctx.fail("unknown_buyer_profile")];
  if (risk.blocked) return [ctx.fail("buyer_risk_blocked")];
  return [
    ctx.mutate(buildInitialEscrowState(payload, ctx.corrId)),
    ...reserveLedgerEffects(ctx, payload.order_id, payload.gross_cents, { view_fence: fence }),
  ];
}

export function approvalReason(
  policy: RiskPolicyRow | undefined,
  risk: BuyerRiskRow | undefined,
  grossCents: Int,
): "high_value" | "risk_flag" | null {
  if (grossCents >= (policy?.high_value_cents ?? 100_000)) return "high_value";
  return risk?.manual_review || policy?.freeze_captures ? "risk_flag" : null;
}
