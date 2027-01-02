import type { Int, SchemaDef } from "@capcli/protocol";
import { s } from "@capcli/sdk";

const str: SchemaDef<string> = s.string();
const intS: SchemaDef<Int> = s.int();
const obj = s.object;
const en = s.enum;
const io = s.io_reply;

export const escrowStateSchema = obj({
  status: en(["awaiting_payment", "reserved", "awaiting_approval", "webhook_received", "captured", "disputed", "failed"]).index(),
  buyer: obj({
    account_id: s.ref("buyer_profile"),
    email: str.pii(),
    tax_ref: str.secret(),
  }),
  escrow: s.nullable(
    obj({
      psp_intent_id: str.index(),
      currency: s.literal("USD"),
      gross_cents: intS,
      splits: s.array(obj({ merchant_id: str, share_cents: intS, fee_bps: intS, settled_at: intS.optional() })),
      receipt_blob: str.nullable(),
    }),
  ),
  approval_gate: s.nullable(obj({ gate_id: str.index(), reason: en(["high_value", "risk_flag"]) })),
  meta: obj({ last_corr_id: str.noise(), turn_seq: intS.volatile() }),
});

export const escrowStateV1Schema = obj({
  status: en(["awaiting_payment", "reserved", "captured", "disputed", "failed"]),
  buyer_id: str,
  buyer_email: str.pii(),
});

export const checkoutSubmittedSchema = obj({
  order_id: str,
  buyer_account_id: s.ref("buyer_profile"),
  buyer_email: str.pii(),
  buyer_tax_ref: str.secret(),
  gross_cents: intS,
  merchants: s.array(obj({ merchant_id: str, bps: intS })),
  invoice_pdf_blob: str.nullable(),
});

export const checkoutSubmittedV1Schema = obj({ order_id: str, buyer_id: str, gross_cents: intS });
export const ledgerReservedSchema = obj({ hold_id: str, ok: s.boolean() });
export const stripeIntentReadySchema = io("stripe", "create_intent");
export const stewardApprovedSchema = obj({
  gate_id: str,
  decision: en(["approve", "reject"]),
  note: str.optional(),
});
export const stripeCapturedSchema = io("stripe", "capture");
export const stripeWebhookCapturedSchema = obj({
  order_id: str,
  psp_intent_id: str,
  captured_cents: intS,
  webhook_ts: intS,
});
export const reconcileWebhookSchema = obj({ psp_intent_id: str, decision: en(["commit", "release"]) });
export const stripeTerminalReplySchema = io("stripe", "refund");
export const sagaTimeoutSchema = obj({ phase: en(["reserve", "intent", "approval", "capture"]) });
export const fraudFlaggedSchema = obj({ order_id: str, reason: str });
