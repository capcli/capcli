import type { Int, SchemaDef } from "@capcli/protocol";
import { s } from "@capcli/sdk";

const str: SchemaDef<string> = s.string();
const intS: SchemaDef<Int> = s.int();

export const escrowStateSchema = s.object({
  status: s.enum(["awaiting_payment", "reserved", "awaiting_approval", "webhook_received", "captured", "disputed", "failed"]).index(),
  buyer: s.object({
    account_id: s.ref("buyer_profile"),
    email: str.pii(),
    tax_ref: str.secret(),
  }),
  escrow: s.nullable(
    s.object({
      psp_intent_id: str.index(),
      currency: s.literal("USD"),
      gross_cents: intS,
      splits: s.array(s.object({ merchant_id: str, share_cents: intS, fee_bps: intS, settled_at: intS.optional() })),
      receipt_blob: str.nullable(),
    }),
  ),
  approval_gate: s.nullable(s.object({ gate_id: str.index(), reason: s.enum(["high_value", "risk_flag"]) })),
  meta: s.object({ last_corr_id: str.noise(), turn_seq: intS.volatile() }),
});

export const escrowStateV1Schema = s.object({
  status: s.enum(["awaiting_payment", "reserved", "captured", "disputed", "failed"]),
  buyer_id: str,
  buyer_email: str.pii(),
});

export const checkoutSubmittedSchema = s.object({
  order_id: str,
  buyer_account_id: s.ref("buyer_profile"),
  buyer_email: str.pii(),
  buyer_tax_ref: str.secret(),
  gross_cents: intS,
  merchants: s.array(s.object({ merchant_id: str, bps: intS })),
  invoice_pdf_blob: str.nullable(),
});

export const checkoutSubmittedV1Schema = s.object({ order_id: str, buyer_id: str, gross_cents: intS });
export const ledgerReservedSchema = s.object({ hold_id: str, ok: s.boolean() });
export const stripeIntentReadySchema = s.io_reply("stripe", "create_intent");
export const stewardApprovedSchema = s.object({
  gate_id: str,
  decision: s.enum(["approve", "reject"]),
  note: str.optional(),
});
export const stripeCapturedSchema = s.io_reply("stripe", "capture");
export const stripeWebhookCapturedSchema = s.object({
  order_id: str,
  psp_intent_id: str,
  captured_cents: intS,
  webhook_ts: intS,
});
export const reconcileWebhookSchema = s.object({ psp_intent_id: str, decision: s.enum(["commit", "release"]) });
export const stripeTerminalReplySchema = s.io_reply("stripe", "refund");
export const sagaTimeoutSchema = s.object({ phase: s.enum(["reserve", "intent", "approval", "capture"]) });
export const fraudFlaggedSchema = s.object({ order_id: str, reason: str });
