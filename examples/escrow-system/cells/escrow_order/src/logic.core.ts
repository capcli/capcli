import type { CellContext, Effect, Int, JcsObject, Taint } from "@capcli/protocol";
import type { CellMessages, CellStates, ContractIoMap, ContractSendMap } from "@capcli/sdk";
import { int } from "@capcli/sdk";
import { computePlatformSplits } from "../../../lib/escrow_math.core.js";

export type EscrowOrderState = CellStates["escrow_order"];
export type EscrowStatus = EscrowOrderState["status"];
export type EscrowDetails = NonNullable<EscrowOrderState["escrow"]>;
export type CheckoutPayload = CellMessages["escrow_order.checkout_submitted"];
export type SagaPhase = CellMessages["escrow_order.saga_timeout"]["phase"];
export type EscrowSelfMsg = "ledger_reserved" | "stripe_intent_ready" | "stripe_captured" | "stripe_terminal_reply" | "saga_timeout";

export interface BuyerRiskRow {
  readonly account_id: string;
  readonly blocked: boolean;
  readonly manual_review: boolean;
}

export interface RiskPolicyRow {
  readonly high_value_cents: number;
  readonly freeze_captures: boolean;
}

const numValue = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0) ? value : undefined;

const readRow = <T>(row: JcsObject | undefined, fn: (row: JcsObject) => T | undefined): T | undefined => {
  if (row === undefined) return undefined;
  try {
    return fn(row);
  } catch {
    return undefined;
  }
};

export const readBuyerRisk = (row: JcsObject | undefined): BuyerRiskRow | undefined =>
  readRow(row, (row) => {
    const account_id = row["account_id"];
    const blocked = numValue(row["blocked"]);
    const manual_review = numValue(row["manual_review"]);
    if (typeof account_id !== "string" || blocked === undefined || manual_review === undefined) return undefined;
    return { account_id, blocked: blocked === 1, manual_review: manual_review === 1 };
  });

export const readRiskPolicy = (row: JcsObject | undefined): RiskPolicyRow | undefined =>
  readRow(row, (row) => {
    const high_value_cents = numValue(row["high_value_cents"]);
    const freeze_captures = numValue(row["freeze_captures"]);
    if (high_value_cents === undefined || freeze_captures === undefined) return undefined;
    return { high_value_cents, freeze_captures: freeze_captures === 1 };
  });

export const approvalReason = (
  policy: RiskPolicyRow | undefined,
  risk: BuyerRiskRow | undefined,
  grossCents: Int,
): "high_value" | "risk_flag" | null =>
  grossCents >= (policy?.high_value_cents ?? 100_000) ? "high_value" : risk?.manual_review || policy?.freeze_captures ? "risk_flag" : null;

export const isTerminalStatus = (status: EscrowStatus): boolean => status === "captured" || status === "disputed" || status === "failed";

const initialState = (
  status: EscrowStatus,
  buyer: EscrowOrderState["buyer"],
  escrow: EscrowOrderState["escrow"],
  corr_id: string,
  turn_seq: number,
): EscrowOrderState => ({ status, buyer, escrow, approval_gate: null, meta: { last_corr_id: corr_id, turn_seq: int(turn_seq) } });

export const upcastV1State = (old: {
  status: "awaiting_payment" | "reserved" | "captured" | "disputed" | "failed";
  buyer_id: string;
  buyer_email: string;
}): EscrowOrderState =>
  initialState(old.status, { account_id: old.buyer_id, email: old.buyer_email, tax_ref: "LEGACY" }, null, "migrated_v1", 0);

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

export const buildInitialEscrowState = (p: CheckoutPayload, corr_id: string): EscrowOrderState =>
  initialState(
    "awaiting_payment",
    { account_id: p.buyer_account_id, email: p.buyer_email, tax_ref: p.buyer_tax_ref },
    {
      psp_intent_id: "",
      currency: "USD",
      gross_cents: p.gross_cents,
      splits: computePlatformSplits(p.gross_cents, p.merchants),
      receipt_blob: p.invoice_pdf_blob,
    },
    corr_id,
    1,
  );

export type EscrowOrderCtx = CellContext<
  "partitioned",
  EscrowOrderState,
  EscrowSelfMsg,
  Taint,
  ContractSendMap,
  ContractIoMap,
  "escrow_order"
>;

export const failWith = (ctx: EscrowOrderCtx, reason: string): readonly Effect[] => [ctx.fail(reason)];

export const nextState = (
  state: EscrowOrderState,
  status: EscrowStatus,
  extra: Partial<EscrowOrderState> = {},
  corr_id?: string,
): EscrowOrderState => ({
  ...state,
  status,
  meta: { last_corr_id: corr_id ?? state.meta.last_corr_id, turn_seq: int(state.meta.turn_seq + 1) },
  ...extra,
});

export const escrowEvent = (ctx: EscrowOrderCtx, state: EscrowOrderState, kind: string, gate_id?: string): Effect =>
  ctx.send("topic.escrow_event", {
    account_id: state.buyer.account_id,
    kind,
    ...(gate_id === undefined ? {} : { gate_id }),
  });

const terminalEffects = (
  ctx: EscrowOrderCtx,
  state: EscrowOrderState,
  status: EscrowStatus,
  settled: boolean,
  ledger: "ledger.release" | "ledger.refund",
  eventKind?: string,
): readonly Effect[] => {
  const pspId = state.escrow?.psp_intent_id ?? "";
  const stripe =
    pspId.length === 0
      ? []
      : [
          ctx.io(
            "stripe",
            settled ? "refund" : "cancel_intent",
            settled ? { payment_intent: pspId } : { id: pspId },
            ctx.self("stripe_terminal_reply"),
          ),
        ];
  const base = [
    ctx.cancelSelfCorr(state.meta.last_corr_id),
    ctx.mutate(nextState(state, status, { approval_gate: null })),
    ...stripe,
    ctx.send(ledger, { order_id: ctx.partition_key }),
  ];
  return eventKind ? [...base, escrowEvent(ctx, state, eventKind)] : base;
};

export const failAndReleaseEffects = (ctx: EscrowOrderCtx, state: EscrowOrderState, eventKind?: string): readonly Effect[] =>
  terminalEffects(ctx, state, "failed", state.status === "webhook_received", "ledger.release", eventKind);

export function fraudFlaggedEffects(ctx: EscrowOrderCtx, state: EscrowOrderState | null, orderId: string): readonly Effect[] {
  if (orderId !== ctx.partition_key) return failWith(ctx, "partition_key_mismatch");
  if (!state?.escrow) return failWith(ctx, "unknown_order");
  const status = state.status;
  if (status === "disputed" || status === "failed")
    return failWith(ctx, status === "disputed" ? "already_disputed" : "invalid_fraud_state");
  const settled = status === "captured" || status === "webhook_received";
  return terminalEffects(ctx, state, "disputed", settled, settled ? "ledger.refund" : "ledger.release");
}

export function captureCommitEffects(ctx: EscrowOrderCtx, state: EscrowOrderState, escrow: EscrowDetails, kind: string): readonly Effect[] {
  return [
    ctx.cancelSelfCorr(state.meta.last_corr_id),
    ctx.cancelSelfCorr(),
    ctx.mutate(
      nextState(state, "captured", {
        approval_gate: null,
        escrow: { ...escrow, splits: escrow.splits.map((sp) => ({ ...sp, settled_at: int(ctx.ts) })) },
      }),
    ),
    ctx.send("ledger.commit", { order_id: ctx.partition_key, settled_cents: escrow.gross_cents }),
    escrowEvent(ctx, state, kind),
  ];
}
