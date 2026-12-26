import type { Int, IoReply } from "@capcli/protocol";

declare module "@capcli/sdk" {
  interface CellMessages {
    readonly "buyer_profile.upsert": {
      readonly account_id: string;
      readonly blocked: boolean;
      readonly manual_review: boolean;
      readonly tier: "standard" | "vip";
    };
    readonly "escrow_order.checkout_submitted": {
      readonly buyer_account_id: string;
      readonly buyer_email: string;
      readonly buyer_tax_ref: string;
      readonly gross_cents: Int;
      readonly invoice_pdf_blob: string | null;
      readonly merchants: readonly { readonly bps: Int; readonly merchant_id: string }[];
      readonly order_id: string;
    };
    readonly "escrow_order.fraud_flagged": { readonly order_id: string; readonly reason: string };
    readonly "escrow_order.ledger_reserved": { readonly hold_id: string; readonly ok: boolean };
    readonly "escrow_order.reconcile_webhook": { readonly decision: "commit" | "release"; readonly psp_intent_id: string };
    readonly "escrow_order.saga_timeout": { readonly phase: "reserve" | "intent" | "approval" | "capture" };
    readonly "escrow_order.steward_approved": {
      readonly decision: "approve" | "reject";
      readonly gate_id: string;
      readonly note?: string | undefined;
    };
    readonly "escrow_order.stripe_captured": IoReply<{ readonly id: string; readonly status: string }>;
    readonly "escrow_order.stripe_intent_ready": IoReply<{ readonly client_secret: string; readonly id: string }>;
    readonly "escrow_order.stripe_terminal_reply": IoReply<{ readonly id: string; readonly status: string }>;
    readonly "escrow_order.stripe_webhook_captured": {
      readonly captured_cents: Int;
      readonly order_id: string;
      readonly psp_intent_id: string;
      readonly webhook_ts: Int;
    };
    readonly "ledger.commit": { readonly order_id: string; readonly settled_cents: Int };
    readonly "ledger.refund": { readonly order_id: string };
    readonly "ledger.release": { readonly order_id: string };
    readonly "ledger.reserve": { readonly amount_cents: Int; readonly order_id: string };
    readonly "legacy_fee_calc.noop": Record<string, never>;
    readonly "notify.slack_ack": IoReply<{ readonly ok: boolean; readonly ts?: string | undefined }>;
    readonly "risk_policy.configure": { readonly freeze_captures: boolean; readonly high_value_cents: Int };
    readonly "risk_policy.reset": Record<string, never>;
  }

  interface CellStates {
    readonly buyer_profile: {
      readonly account_id: string;
      readonly blocked: boolean;
      readonly manual_review: boolean;
      readonly tier: "standard" | "vip";
    };
    readonly escrow_order: {
      readonly approval_gate: { readonly gate_id: string; readonly reason: "high_value" | "risk_flag" } | null;
      readonly buyer: { readonly account_id: string; readonly email: string; readonly tax_ref: string };
      readonly escrow: {
        readonly currency: "USD";
        readonly gross_cents: Int;
        readonly psp_intent_id: string;
        readonly receipt_blob: string | null;
        readonly splits: readonly {
          readonly fee_bps: Int;
          readonly merchant_id: string;
          readonly settled_at?: Int | undefined;
          readonly share_cents: Int;
        }[];
      } | null;
      readonly meta: { readonly last_corr_id: string; readonly turn_seq: Int };
      readonly status: "awaiting_payment" | "reserved" | "awaiting_approval" | "webhook_received" | "captured" | "disputed" | "failed";
    };
    readonly ledger: {
      readonly amount_cents: Int;
      readonly hold_id: string | null;
      readonly status: "open" | "reserved" | "committed" | "released" | "refunded";
    };
    readonly legacy_fee_calc: null;
    readonly notify: null;
    readonly risk_policy: { readonly freeze_captures: boolean; readonly high_value_cents: Int };
  }

  interface TopicMessages {
    readonly "topic.escrow_event": { readonly account_id: string; readonly gate_id?: string | undefined; readonly kind: string };
    readonly "topic.fraud_flagged": { readonly order_id: string; readonly reason: string };
  }

  interface IoOperations {
    readonly slack: {
      readonly post_message: {
        readonly req: { readonly channel: string; readonly text: string };
        readonly res: { readonly ok: boolean; readonly ts?: string | undefined };
      };
    };
    readonly stripe: {
      readonly cancel_intent: { readonly req: { readonly id: string }; readonly res: { readonly id: string; readonly status: string } };
      readonly capture: {
        readonly req: { readonly amount_to_capture: Int; readonly id: string };
        readonly res: { readonly id: string; readonly status: string };
      };
      readonly create_intent: {
        readonly req: { readonly amount: Int; readonly currency: "USD" };
        readonly res: { readonly client_secret: string; readonly id: string };
      };
      readonly refund: {
        readonly req: { readonly payment_intent: string };
        readonly res: { readonly id: string; readonly status: string };
      };
    };
  }

  interface Views {
    readonly buyer_risk_profile: {
      readonly params: { readonly account_id?: string | null | undefined };
      readonly row: {
        readonly account_id: string;
        readonly blocked: Int;
        readonly manual_review: Int;
        readonly tier: "standard" | "vip";
        readonly row_epoch: Int;
      };
    };
    readonly escrow_queue: {
      readonly params: { readonly status_filter?: string | null | undefined };
      readonly row: {
        readonly order_id: string;
        readonly risk_rank: Int;
        readonly status: "awaiting_payment" | "reserved" | "awaiting_approval" | "webhook_received" | "captured" | "disputed" | "failed";
        readonly buyer_account_id: string;
        readonly gross_cents: Int | null;
        readonly row_epoch: Int;
      };
    };
    readonly risk_policy_current: {
      readonly params: Record<string, never>;
      readonly row: { readonly policy_key: string; readonly high_value_cents: Int; readonly freeze_captures: Int; readonly row_epoch: Int };
    };
  }

  interface ExternalViews {}
}
