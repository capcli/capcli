import type { Views } from "@capcli/contracts";
import type { Effect } from "@capcli/protocol";
import { int } from "@capcli/sdk";
import type { EscrowOrderState } from "../src/logic.js";

const emptyRiskRows = (): readonly Views["buyer_risk_profile"]["row"][] => [];
const emptyPolicyRows = (): readonly Views["risk_policy_current"]["row"][] => [];

const orderState = (
  status: "reserved" | "captured",
  accountId: string,
  pspId: string,
  gross: number,
  share: number,
  corr: string,
  seq: number,
): EscrowOrderState => ({
  status,
  buyer: { account_id: accountId, email: "a@b.com", tax_ref: "TX-1" },
  escrow: {
    psp_intent_id: pspId,
    currency: "USD",
    gross_cents: int(gross),
    splits: [{ merchant_id: "m_1", share_cents: int(share), fee_bps: int(500) }],
    receipt_blob: null,
  },
  approval_gate: null,
  meta: { last_corr_id: corr, turn_seq: int(seq) },
});

const mutateSendCancelSend = (target: string): readonly { readonly kind: Effect["kind"]; readonly target?: string }[] => [
  { kind: "Mutate" },
  { kind: "Send", target },
  { kind: "Cancel" },
  { kind: "Send" },
];

export const highValueApprovalFixture = () => ({
  name: "high_value_parks_at_approval_gate",
  golden: true,
  state: orderState("reserved", "acct_9", "", 150_000, 142_500, "corr_1", 2),
  message: "stripe_intent_ready" as const,
  payload: { ok: true as const, data: { id: "pi_999", client_secret: "sk_test_999" } },
  prefetched: { risk: { items: emptyRiskRows() }, policy: { items: emptyPolicyRows() } },
  expectEffects: mutateSendCancelSend("topic.escrow_event"),
});

export const v1CheckoutFixture = () => ({
  name: "v1_checkout_upcasts_to_v2",
  golden: true,
  schemaVer: 1,
  state: null,
  message: "checkout_submitted" as const,
  payload: { order_id: "ord_v1", buyer_id: "acct_1", gross_cents: int(10_000) },
  prefetched: {
    risk: {
      items: [
        { account_id: "acct_1", blocked: int(0), manual_review: int(0), tier: "standard", row_epoch: int(1) },
      ] satisfies readonly Views["buyer_risk_profile"]["row"][],
    },
  },
  expectEffects: mutateSendCancelSend("ledger.reserve"),
});

export const fraudRefundFixture = () => ({
  name: "fraud_refunds_captured_order",
  golden: true,
  state: orderState("captured", "acct_1", "pi_cap_1", 25_000, 23_750, "corr_cap_1", 4),
  message: "fraud_flagged" as const,
  payload: { order_id: "ord_fraud_1", reason: "chargeback" },
  expectEffects: [
    { kind: "Cancel" as const },
    { kind: "Mutate" as const },
    { kind: "Io" as const },
    { kind: "Send" as const, target: "ledger.refund" },
  ],
});
