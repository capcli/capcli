import { s } from "@capcli/sdk";

export const escrowStateSchema = s.object({
  status: s.enum(["awaiting_payment", "reserved", "awaiting_approval", "webhook_received", "captured", "disputed", "failed"]).index(),
  buyer: s.object({
    account_id: s.ref("buyer_profile").doc("Foreign key to buyer_profile.partition_key"),
    email: s.string().pii(),
    tax_ref: s.string().secret(),
  }),
  escrow: s.nullable(
    s.object({
      psp_intent_id: s.string().index(),
      currency: s.literal("USD"),
      gross_cents: s.int().doc("Pre-fee order total in USD cents"),
      splits: s.array(s.object({ merchant_id: s.string(), share_cents: s.int(), fee_bps: s.int(), settled_at: s.int().optional() })),
      receipt_blob: s.string().nullable(),
    }),
  ),
  approval_gate: s.nullable(s.object({ gate_id: s.string().index(), reason: s.enum(["high_value", "risk_flag"]) })),
  meta: s.object({ last_corr_id: s.string().noise(), turn_seq: s.int().volatile() }),
});

export const escrowStateV1Schema = s.object({
  status: s.enum(["awaiting_payment", "reserved", "captured", "disputed", "failed"]),
  buyer_id: s.string(),
  buyer_email: s.string().pii(),
});

export const checkoutSubmittedSchema = s.object({
  order_id: s.string(),
  buyer_account_id: s.ref("buyer_profile"),
  buyer_email: s.string().pii(),
  buyer_tax_ref: s.string().secret(),
  gross_cents: s.int(),
  merchants: s.array(s.object({ merchant_id: s.string(), bps: s.int() })),
  invoice_pdf_blob: s.string().nullable(),
});

export const checkoutSubmittedV1Schema = s.object({ order_id: s.string(), buyer_id: s.string(), gross_cents: s.int() });
export const ledgerReservedSchema = s.object({ hold_id: s.string(), ok: s.boolean() });
export const stripeIntentReadySchema = s.ioReply("stripe", "create_intent");
export const stewardApprovedSchema = s.object({
  gate_id: s.string(),
  decision: s.enum(["approve", "reject"]),
  note: s.string().optional(),
});
export const stripeCapturedSchema = s.ioReply("stripe", "capture");
export const stripeWebhookCapturedSchema = s.object({
  order_id: s.string(),
  psp_intent_id: s.string(),
  captured_cents: s.int(),
  webhook_ts: s.int(),
});
export const reconcileWebhookSchema = s.object({ psp_intent_id: s.string(), decision: s.enum(["commit", "release"]) });
export const stripeIntentCancelledSchema = s.ioReply("stripe", "cancel_intent");
export const stripeRefundedSchema = s.ioReply("stripe", "refund");
export const sagaTimeoutSchema = s.object({ phase: s.enum(["reserve", "intent", "approval", "capture"]) });
