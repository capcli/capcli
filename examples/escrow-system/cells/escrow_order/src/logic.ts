import type { CellMessages, CellStates, IoOperations, TopicMessages } from "@capcli/contracts";
import type { Effect, Int, JcsValue } from "@capcli/protocol";
import { int } from "@capcli/sdk";
import { computePlatformSplits } from "../../../lib/escrow_math.js";

export type EscrowOrderState = CellStates["escrow_order"];
export type EscrowStatus = EscrowOrderState["status"];
export type EscrowDetails = NonNullable<EscrowOrderState["escrow"]>;
export type CheckoutPayload = CellMessages["escrow_order.checkout_submitted"];
export type SagaPhase = CellMessages["escrow_order.saga_timeout"]["phase"];
export type EscrowSelfMsg = "ledger_reserved" | "stripe_intent_ready" | "stripe_captured" | "stripe_terminal_reply" | "saga_timeout";
export type JcsRow = { readonly [key: string]: JcsValue };

export interface BuyerRiskRow {
  readonly account_id: string;
  readonly blocked: boolean;
  readonly manual_review: boolean;
}

export interface RiskPolicyRow {
  readonly high_value_cents: number;
  readonly freeze_captures: boolean;
}

export function readBuyerRisk(row: JcsRow | undefined): BuyerRiskRow | undefined {
  if (!row) return undefined;
  const accountId = row["account_id"];
  const blocked = row["blocked"];
  const manualReview = row["manual_review"];
  if (typeof accountId !== "string" || typeof blocked !== "number" || typeof manualReview !== "number") return undefined;
  return { account_id: accountId, blocked: blocked === 1, manual_review: manualReview === 1 };
}

export function readRiskPolicy(row: JcsRow | undefined): RiskPolicyRow | undefined {
  if (!row) return undefined;
  const threshold = row["high_value_cents"];
  const freeze = row["freeze_captures"];
  if (typeof threshold !== "number" || typeof freeze !== "number") return undefined;
  return { high_value_cents: threshold, freeze_captures: freeze === 1 };
}

export function isTerminalStatus(status: EscrowStatus): boolean {
  switch (status) {
    case "captured":
    case "disputed":
    case "failed":
      return true;
    case "awaiting_payment":
    case "reserved":
    case "awaiting_approval":
    case "webhook_received":
      return false;
  }
}

export const isParkedStatus = (status: EscrowStatus): boolean => status === "awaiting_approval" || status === "webhook_received";
export const isSettledStatus = (status: EscrowStatus): boolean => status === "captured" || status === "webhook_received";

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

export function upcastV1Checkout(old: { order_id: string; buyer_id: string; gross_cents: Int }): CheckoutPayload {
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

export function buildInitialEscrowState(p: CheckoutPayload, corrId: string): EscrowOrderState {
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

export function nextTurnMeta(state: EscrowOrderState, corrId?: string): EscrowOrderState["meta"] {
  return { last_corr_id: corrId ?? state.meta.last_corr_id, turn_seq: int(state.meta.turn_seq + 1) };
}

export interface EscrowBaseCtx {
  readonly partitionKey: string;
  readonly corrId: string;
  readonly ts: number;
  fail(reason: string): Effect;
  mutate(next: EscrowOrderState): Effect;
  cancelSelfCorr(corrId?: string): Effect;
  self<TMsg extends EscrowSelfMsg>(msg: TMsg): `escrow_order.${TMsg}`;
  send(target: "ledger.commit", payload: CellMessages["ledger.commit"]): Effect;
  send(target: "ledger.release", payload: CellMessages["ledger.release"]): Effect;
  send(target: "ledger.refund", payload: CellMessages["ledger.refund"]): Effect;
  send(target: "topic.escrow_event", payload: TopicMessages["topic.escrow_event"]): Effect;
  io(
    resourceId: "stripe",
    op: "cancel_intent",
    request: IoOperations["stripe"]["cancel_intent"]["req"],
    replyTo: "escrow_order.stripe_terminal_reply",
  ): Effect;
  io(
    resourceId: "stripe",
    op: "refund",
    request: IoOperations["stripe"]["refund"]["req"],
    replyTo: "escrow_order.stripe_terminal_reply",
  ): Effect;
}

const terminalStripeEffect = (ctx: EscrowBaseCtx, pspId: string, settled: boolean): Effect | null => {
  if (pspId.length === 0) return null;
  if (settled) return ctx.io("stripe", "refund", { payment_intent: pspId }, ctx.self("stripe_terminal_reply"));
  return ctx.io("stripe", "cancel_intent", { id: pspId }, ctx.self("stripe_terminal_reply"));
};

const terminalEffects = (
  ctx: EscrowBaseCtx,
  state: EscrowOrderState,
  next: EscrowOrderState,
  stripeEff: Effect | null,
  ledgerEff: Effect,
): Effect[] => [ctx.cancelSelfCorr(state.meta.last_corr_id), ctx.mutate(next), ...(stripeEff !== null ? [stripeEff] : []), ledgerEff];

export function failAndReleaseEffects(ctx: EscrowBaseCtx, state: EscrowOrderState, eventKind?: string): readonly Effect[] {
  const base = terminalEffects(
    ctx,
    state,
    { ...state, status: "failed", approval_gate: null, meta: nextTurnMeta(state) },
    terminalStripeEffect(ctx, state.escrow?.psp_intent_id ?? "", state.status === "webhook_received"),
    ctx.send("ledger.release", { order_id: ctx.partitionKey }),
  );
  return eventKind ? [...base, ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: eventKind })] : base;
}

export function fraudFlaggedEffects(ctx: EscrowBaseCtx, state: EscrowOrderState | null, orderId: string): readonly Effect[] {
  if (orderId !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
  if (!state?.escrow) return [ctx.fail("unknown_order")];
  if (state.status === "disputed" || state.status === "failed") {
    return [ctx.fail(state.status === "disputed" ? "already_disputed" : "invalid_fraud_state")];
  }
  const settled = isSettledStatus(state.status);
  return terminalEffects(
    ctx,
    state,
    { ...state, status: "disputed", approval_gate: null, meta: nextTurnMeta(state) },
    terminalStripeEffect(ctx, state.escrow.psp_intent_id, settled),
    settled ? ctx.send("ledger.refund", { order_id: ctx.partitionKey }) : ctx.send("ledger.release", { order_id: ctx.partitionKey }),
  );
}

export function captureCommitEffects(ctx: EscrowBaseCtx, state: EscrowOrderState, escrow: EscrowDetails, kind: string): readonly Effect[] {
  return [
    ctx.cancelSelfCorr(state.meta.last_corr_id),
    ctx.cancelSelfCorr(),
    ctx.mutate({
      ...state,
      status: "captured",
      approval_gate: null,
      escrow: { ...escrow, splits: escrow.splits.map((sp) => ({ ...sp, settled_at: int(ctx.ts) })) },
      meta: nextTurnMeta(state),
    }),
    ctx.send("ledger.commit", { order_id: ctx.partitionKey, settled_cents: escrow.gross_cents }),
    ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind }),
  ];
}
