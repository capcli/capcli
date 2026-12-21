import type { Effect, Int, JcsValue, SignalPrecondition } from "@capcli/protocol";
import { isValidCheckoutBuyer, isValidMerchantSplits } from "../../../lib/escrow_math";
import { type EscrowDetails, type EscrowOrderState, buildInitialEscrowState } from "./logic";

export function sagaTimeoutOpts<TReply, TTimeout>(
  replyTo: TReply,
  onTimeout: TTimeout,
  phase: "reserve" | "intent" | "approval" | "capture",
  timeoutMs = 20_000,
): {
  replyTo: TReply;
  timeoutSlot: "saga";
  timeoutMs: number;
  onTimeout: TTimeout;
  timeoutPayload: { phase: "reserve" | "intent" | "approval" | "capture" };
} {
  return { replyTo, timeoutSlot: "saga", timeoutMs, onTimeout, timeoutPayload: { phase } };
}

type SagaOpts<TReply extends string> = ReturnType<typeof sagaTimeoutOpts<`escrow_order.${TReply}`, "escrow_order.saga_timeout">>;

export interface SagaIoCtx {
  awaitIo(
    resourceId: "stripe",
    op: "create_intent",
    request: { amount: Int; currency: "USD" },
    opts: SagaOpts<"stripe_intent_ready">,
  ): readonly Effect[];
  awaitIo(
    resourceId: "stripe",
    op: "capture",
    request: { id: string; amount_to_capture: Int },
    opts: SagaOpts<"stripe_captured">,
  ): readonly Effect[];
  awaitSend(
    target: "ledger.reserve",
    payload: { order_id: string; amount_cents: Int },
    opts: SagaOpts<"ledger_reserved"> & { precondition?: SignalPrecondition },
  ): readonly Effect[];
  self<TMsg extends "ledger_reserved" | "stripe_intent_ready" | "stripe_captured" | "saga_timeout">(msg: TMsg): `escrow_order.${TMsg}`;
}

export function reserveLedgerEffects(ctx: SagaIoCtx, orderId: string, gross: Int, precondition?: SignalPrecondition): readonly Effect[] {
  return ctx.awaitSend(
    "ledger.reserve",
    { order_id: orderId, amount_cents: gross },
    {
      ...sagaTimeoutOpts(ctx.self("ledger_reserved"), ctx.self("saga_timeout"), "reserve", 30_000),
      ...(precondition !== undefined ? { precondition } : {}),
    },
  );
}

export function createIntentEffects(ctx: SagaIoCtx, gross: Int): readonly Effect[] {
  return ctx.awaitIo(
    "stripe",
    "create_intent",
    { amount: gross, currency: "USD" },
    sagaTimeoutOpts(ctx.self("stripe_intent_ready"), ctx.self("saga_timeout"), "intent"),
  );
}

export function captureIntentEffects(ctx: SagaIoCtx, escrow: EscrowDetails): readonly Effect[] {
  return ctx.awaitIo(
    "stripe",
    "capture",
    { id: escrow.psp_intent_id, amount_to_capture: escrow.gross_cents },
    sagaTimeoutOpts(ctx.self("stripe_captured"), ctx.self("saga_timeout"), "capture"),
  );
}

export interface CheckoutPayload {
  order_id: string;
  buyer_account_id: string;
  buyer_email: string;
  buyer_tax_ref: string;
  gross_cents: Int;
  merchants: readonly { merchant_id: string; bps: Int }[];
  invoice_pdf_blob: string | null;
}

export interface CheckoutCtx extends SagaIoCtx {
  readonly partitionKey: string;
  readonly corrId: string;
  fail(reason: string): Effect;
  mutate(next: EscrowOrderState): Effect;
  cancelSelfCorr(corrId?: string): Effect;
  send(target: "ledger.commit", payload: { order_id: string; settled_cents: Int }): Effect;
}

const redriveCheckoutEffects = (ctx: CheckoutCtx, state: EscrowOrderState, payload: CheckoutPayload): readonly Effect[] => {
  if (state.escrow === null || state.status === "awaiting_payment") return reserveLedgerEffects(ctx, payload.order_id, payload.gross_cents);
  return state.escrow.psp_intent_id.length === 0
    ? createIntentEffects(ctx, state.escrow.gross_cents)
    : captureIntentEffects(ctx, state.escrow);
};

const resumeCheckoutEffects = (ctx: CheckoutCtx, state: EscrowOrderState, payload: CheckoutPayload): readonly Effect[] => {
  const sameOrder = state.buyer.account_id === payload.buyer_account_id && state.escrow?.gross_cents === payload.gross_cents;
  if (!sameOrder || state.escrow === null || ["failed", "disputed"].includes(state.status)) {
    return [ctx.fail("duplicate_checkout_init")];
  }
  if (state.status === "captured")
    return [ctx.send("ledger.commit", { order_id: ctx.partitionKey, settled_cents: state.escrow.gross_cents })];
  if (["awaiting_approval", "webhook_received"].includes(state.status)) return [];
  return [ctx.cancelSelfCorr(state.meta.last_corr_id), ...redriveCheckoutEffects(ctx, state, payload)];
};

export function checkoutEffects(
  ctx: CheckoutCtx,
  state: EscrowOrderState | null,
  payload: CheckoutPayload,
  risk: { readonly [key: string]: JcsValue } | undefined,
  fence: SignalPrecondition["view_fence"],
): readonly Effect[] {
  if (payload.order_id !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
  if (payload.gross_cents <= 0 || !isValidMerchantSplits(payload.merchants)) return [ctx.fail("invalid_checkout_amounts")];
  if (!isValidCheckoutBuyer(payload.buyer_account_id, payload.buyer_email, payload.buyer_tax_ref))
    return [ctx.fail("invalid_checkout_input")];
  if (state !== null) return resumeCheckoutEffects(ctx, state, payload);
  if (risk === undefined) return [ctx.fail("unknown_buyer_profile")];
  if (risk["blocked"] === 1) return [ctx.fail("buyer_risk_blocked")];
  return [
    ctx.mutate(buildInitialEscrowState(payload, ctx.corrId)),
    ...reserveLedgerEffects(ctx, payload.order_id, payload.gross_cents, { view_fence: fence }),
  ];
}

export function approvalReason(
  policy: { readonly [key: string]: JcsValue } | undefined,
  risk: { readonly [key: string]: JcsValue } | undefined,
  grossCents: Int,
): "high_value" | "risk_flag" | null {
  const threshold = policy?.["high_value_cents"];
  if (grossCents >= (typeof threshold === "number" ? threshold : 100_000)) return "high_value";
  return risk?.["manual_review"] === 1 || policy?.["freeze_captures"] === 1 ? "risk_flag" : null;
}
