import type { Effect, Int } from "@capcli/protocol";
import { int } from "@capcli/sdk";
import { computePlatformSplits } from "../../../lib/escrow_math";

export interface SplitEntry {
  merchant_id: string;
  share_cents: Int;
  fee_bps: Int;
  settled_at?: Int | undefined;
}

export interface EscrowDetails {
  psp_intent_id: string;
  currency: "USD";
  gross_cents: Int;
  splits: readonly SplitEntry[];
  receipt_blob: string | null;
}

export interface EscrowOrderState {
  status: "awaiting_payment" | "reserved" | "awaiting_approval" | "webhook_received" | "captured" | "disputed" | "failed";
  buyer: { account_id: string; email: string; tax_ref: string };
  escrow: EscrowDetails | null;
  approval_gate: { gate_id: string; reason: "high_value" | "risk_flag" } | null;
  meta: { last_corr_id: string; turn_seq: Int };
}

export function upcastV1State(old: {
  status: "awaiting_payment" | "reserved" | "captured" | "disputed" | "failed";
  buyer_id: string;
  buyer_email: string;
}): EscrowOrderState {
  return {
    status: old.status,
    buyer: { account_id: old.buyer_id, email: old.buyer_email, tax_ref: "LEGACY" },
    escrow: null,
    approval_gate: null,
    meta: { last_corr_id: "migrated_v1", turn_seq: int(0) },
  };
}

export function upcastV1Checkout(old: { order_id: string; buyer_id: string; gross_cents: Int }): {
  order_id: string;
  buyer_account_id: string;
  buyer_email: string;
  buyer_tax_ref: string;
  gross_cents: Int;
  merchants: { merchant_id: string; bps: Int }[];
  invoice_pdf_blob: null;
} {
  return {
    order_id: old.order_id,
    buyer_account_id: old.buyer_id,
    buyer_email: "legacy@invalid",
    buyer_tax_ref: "LEGACY",
    gross_cents: old.gross_cents,
    merchants: [{ merchant_id: "default", bps: int(10_000) }],
    invoice_pdf_blob: null,
  };
}

export function buildInitialEscrowState(
  p: {
    buyer_account_id: string;
    buyer_email: string;
    buyer_tax_ref: string;
    gross_cents: Int;
    merchants: readonly { merchant_id: string; bps: Int }[];
    invoice_pdf_blob: string | null;
  },
  corrId: string,
): EscrowOrderState {
  return {
    status: "awaiting_payment",
    buyer: { account_id: p.buyer_account_id, email: p.buyer_email, tax_ref: p.buyer_tax_ref },
    escrow: {
      psp_intent_id: "",
      currency: "USD",
      gross_cents: p.gross_cents,
      splits: computePlatformSplits(p.gross_cents, p.merchants),
      receipt_blob: p.invoice_pdf_blob,
    },
    approval_gate: null,
    meta: { last_corr_id: corrId, turn_seq: int(1) },
  };
}

export function nextTurnMeta(state: EscrowOrderState): { last_corr_id: string; turn_seq: Int } {
  return { ...state.meta, turn_seq: int(state.meta.turn_seq + 1) };
}

export interface TerminalEffectCtx {
  readonly partitionKey: string;
  fail(reason: string): Effect;
  cancelSelfCorr(corrId?: string): Effect;
  mutate(next: EscrowOrderState): Effect;
  send(target: "ledger.release", payload: { order_id: string }): Effect;
  send(target: "topic.escrow_event", payload: { account_id: string; kind: string }): Effect;
  io(resourceId: "stripe", op: "cancel_intent", request: { id: string }, replyTo: "escrow_order.stripe_terminal_reply"): Effect;
  io(resourceId: "stripe", op: "refund", request: { payment_intent: string }, replyTo: "escrow_order.stripe_terminal_reply"): Effect;
  self<TMsg extends "stripe_terminal_reply">(msg: TMsg): `escrow_order.${TMsg}`;
}

export type CaptureCommitCtx = TerminalEffectCtx & {
  readonly ts: number;
  send(target: "ledger.commit", payload: { order_id: string; settled_cents: Int }): Effect;
};

export type FraudEffectCtx = TerminalEffectCtx & {
  send(target: "ledger.refund", payload: { order_id: string }): Effect;
};

const terminalStripeEffect = (ctx: TerminalEffectCtx, pspId: string, settled: boolean): Effect | null => {
  if (pspId.length === 0) return null;
  if (settled) return ctx.io("stripe", "refund", { payment_intent: pspId }, ctx.self("stripe_terminal_reply"));
  return ctx.io("stripe", "cancel_intent", { id: pspId }, ctx.self("stripe_terminal_reply"));
};

const terminalEffects = (
  ctx: TerminalEffectCtx,
  state: EscrowOrderState,
  next: EscrowOrderState,
  stripeEff: Effect | null,
  ledgerEff: Effect,
): Effect[] => [ctx.cancelSelfCorr(state.meta.last_corr_id), ctx.mutate(next), ...(stripeEff !== null ? [stripeEff] : []), ledgerEff];

export function failAndReleaseEffects(ctx: TerminalEffectCtx, state: EscrowOrderState, eventKind?: string): readonly Effect[] {
  const base = terminalEffects(
    ctx,
    state,
    { ...state, status: "failed", approval_gate: null, meta: nextTurnMeta(state) },
    terminalStripeEffect(ctx, state.escrow?.psp_intent_id ?? "", state.status === "webhook_received"),
    ctx.send("ledger.release", { order_id: ctx.partitionKey }),
  );
  return eventKind ? [...base, ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: eventKind })] : base;
}

export function fraudFlaggedEffects(ctx: FraudEffectCtx, state: EscrowOrderState | null, orderId: string): readonly Effect[] {
  if (orderId !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
  if (!state?.escrow) return [ctx.fail("unknown_order")];
  if (state.status === "disputed" || state.status === "failed") {
    return [ctx.fail(state.status === "disputed" ? "already_disputed" : "invalid_fraud_state")];
  }
  const settled = state.status === "captured" || state.status === "webhook_received";
  return terminalEffects(
    ctx,
    state,
    { ...state, status: "disputed", approval_gate: null, meta: nextTurnMeta(state) },
    terminalStripeEffect(ctx, state.escrow.psp_intent_id, settled),
    settled ? ctx.send("ledger.refund", { order_id: ctx.partitionKey }) : ctx.send("ledger.release", { order_id: ctx.partitionKey }),
  );
}

export function captureCommitEffects(
  ctx: CaptureCommitCtx,
  state: EscrowOrderState,
  escrow: EscrowDetails,
  kind: string,
): readonly Effect[] {
  return [
    ctx.cancelSelfCorr(state.meta.last_corr_id),
    ctx.cancelSelfCorr(),
    ctx.mutate({
      ...state,
      status: "captured",
      escrow: { ...escrow, splits: escrow.splits.map((sp) => ({ ...sp, settled_at: int(ctx.ts) })) },
      meta: nextTurnMeta(state),
    }),
    ctx.send("ledger.commit", { order_id: ctx.partitionKey, settled_cents: escrow.gross_cents }),
    ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind }),
  ];
}
