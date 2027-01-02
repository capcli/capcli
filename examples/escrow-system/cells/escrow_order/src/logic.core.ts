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

const malformedRow = (view: string, field: string, value: unknown): never => {
  throw new Error(`malformed ${view} row: ${field} must be a valid view column value, got ${JSON.stringify(value) ?? String(value)}`);
};

const flagValue = (view: string, field: string, value: unknown): boolean => {
  if (value !== 0 && value !== 1) return malformedRow(view, field, value);
  return value === 1;
};

const centsValue = (view: string, field: string, value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return malformedRow(view, field, value);
  return value;
};

export const readBuyerRisk = (row: JcsObject | undefined): BuyerRiskRow | undefined => {
  if (row === undefined) return undefined;
  const account_id = row["account_id"];
  if (typeof account_id !== "string" || account_id.length === 0) return malformedRow("buyer_risk_profile", "account_id", account_id);
  return {
    account_id,
    blocked: flagValue("buyer_risk_profile", "blocked", row["blocked"]),
    manual_review: flagValue("buyer_risk_profile", "manual_review", row["manual_review"]),
  };
};

export const readRiskPolicy = (row: JcsObject | undefined): RiskPolicyRow | undefined => {
  if (row === undefined) return undefined;
  return {
    high_value_cents: centsValue("risk_policy_current", "high_value_cents", row["high_value_cents"]),
    freeze_captures: flagValue("risk_policy_current", "freeze_captures", row["freeze_captures"]),
  };
};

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
