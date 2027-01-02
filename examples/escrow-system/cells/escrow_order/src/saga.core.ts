import type { CellAwaitIoOptions, Effect, Int, SignalPrecondition } from "@capcli/protocol";
import type { CellMessages, IoOperations } from "@capcli/sdk";
import { computePlatformSplits, isValidCheckoutBuyer, isValidMerchantSplits } from "../../../lib/escrow_math.core.js";
import {
  type BuyerRiskRow,
  type CheckoutPayload,
  type EscrowDetails,
  type EscrowOrderCtx,
  type EscrowOrderState,
  type SagaPhase,
  buildInitialEscrowState,
  failWith,
  nextState,
} from "./logic.core.js";

export type SagaOpts<TReply extends string> = CellAwaitIoOptions<
  TReply,
  "escrow_order.saga_timeout",
  CellMessages["escrow_order.saga_timeout"]
>;

const sagaTimeoutOpts = <TReply extends `escrow_order.${string}`>(
  ctx: EscrowOrderCtx,
  reply_to: TReply,
  phase: SagaPhase,
  timeout_ms = 20_000,
): SagaOpts<TReply> => ({
  reply_to,
  timeout_slot: "saga",
  timeout_ms,
  on_timeout: ctx.self("saga_timeout"),
  timeout_payload: { phase },
});

const reserveLedgerEffects = (ctx: EscrowOrderCtx, payload: CheckoutPayload, precondition?: SignalPrecondition): readonly Effect[] =>
  ctx.awaitSend(
    "ledger.reserve",
    { order_id: payload.order_id, amount_cents: payload.gross_cents },
    { ...sagaTimeoutOpts(ctx, ctx.self("ledger_reserved"), "reserve", 30_000), precondition },
  );

const awaitStripe = <TOp extends "create_intent" | "capture">(
  ctx: EscrowOrderCtx,
  op: TOp,
  request: IoOperations["stripe"][TOp]["req"],
): readonly Effect[] =>
  ctx.awaitIo(
    "stripe",
    op,
    request,
    sagaTimeoutOpts(ctx, ctx.self(op === "capture" ? "stripe_captured" : "stripe_intent_ready"), op === "capture" ? "capture" : "intent"),
  );

export const createIntentEffects = (ctx: EscrowOrderCtx, gross: Int): readonly Effect[] =>
  awaitStripe(ctx, "create_intent", { amount: gross, currency: "USD" });

export const captureIntentEffects = (ctx: EscrowOrderCtx, escrow: EscrowDetails): readonly Effect[] =>
  awaitStripe(ctx, "capture", { id: escrow.psp_intent_id, amount_to_capture: escrow.gross_cents });

const sameCheckoutTerms = (state: EscrowOrderState, escrow: EscrowDetails, payload: CheckoutPayload): boolean => {
  const splits = computePlatformSplits(payload.gross_cents, payload.merchants);
  const buyer = state.buyer;
  return (
    buyer.account_id === payload.buyer_account_id &&
    buyer.email === payload.buyer_email &&
    buyer.tax_ref === payload.buyer_tax_ref &&
    escrow.gross_cents === payload.gross_cents &&
    escrow.receipt_blob === payload.invoice_pdf_blob &&
    escrow.splits.length === splits.length &&
    escrow.splits.every((sp, i) => sp.merchant_id === splits.at(i)?.merchant_id && sp.share_cents === splits.at(i)?.share_cents)
  );
};

const resumeCheckoutEffects = (ctx: EscrowOrderCtx, state: EscrowOrderState, payload: CheckoutPayload): readonly Effect[] => {
  const escrow = state.escrow;
  if (escrow === null || state.status === "failed" || state.status === "disputed") return failWith(ctx, "duplicate_checkout_init");
  if (!sameCheckoutTerms(state, escrow, payload)) return failWith(ctx, "checkout_terms_changed");
  if (state.status === "captured") return [ctx.send("ledger.commit", { order_id: ctx.partition_key, settled_cents: escrow.gross_cents })];
  if (state.status === "awaiting_approval" || state.status === "webhook_received") return [];
  return [
    ctx.cancelSelfCorr(state.meta.last_corr_id),
    ctx.mutate(nextState(state, state.status, {}, ctx.corr_id)),
    ...(state.status === "awaiting_payment"
      ? reserveLedgerEffects(ctx, payload)
      : escrow.psp_intent_id.length === 0
        ? createIntentEffects(ctx, escrow.gross_cents)
        : captureIntentEffects(ctx, escrow)),
  ];
};

export function checkoutEffects(
  ctx: EscrowOrderCtx,
  state: EscrowOrderState | null,
  payload: CheckoutPayload,
  risk: BuyerRiskRow | undefined,
  fence: SignalPrecondition["view_fence"],
): readonly Effect[] {
  const invalid =
    payload.order_id !== ctx.partition_key
      ? "partition_key_mismatch"
      : payload.gross_cents <= 0 || !isValidMerchantSplits(payload.merchants)
        ? "invalid_checkout_amounts"
        : !isValidCheckoutBuyer(payload.buyer_account_id, payload.buyer_email, payload.buyer_tax_ref)
          ? "invalid_checkout_input"
          : null;
  if (invalid !== null) return failWith(ctx, invalid);
  if (state !== null) return resumeCheckoutEffects(ctx, state, payload);
  if (risk === undefined || risk.blocked) return failWith(ctx, risk === undefined ? "unknown_buyer_profile" : "buyer_risk_blocked");
  return [ctx.mutate(buildInitialEscrowState(payload, ctx.corr_id)), ...reserveLedgerEffects(ctx, payload, { view_fence: fence })];
}
