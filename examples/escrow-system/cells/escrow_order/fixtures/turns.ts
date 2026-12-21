export const highValueApprovalFixture = () => ({
  name: "high_value_parks_at_approval_gate",
  golden: true,
  state: {
    status: "reserved" as const,
    buyer: { account_id: "acct_9", email: "a@b.com", tax_ref: "TX-1" },
    escrow: {
      psp_intent_id: "",
      currency: "USD" as const,
      gross_cents: 150_000,
      splits: [{ merchant_id: "m_1", share_cents: 142_500, fee_bps: 500 }],
      receipt_blob: null,
    },
    approval_gate: null,
    meta: { last_corr_id: "corr_1", turn_seq: 2 },
  },
  message: "stripe_intent_ready" as const,
  payload: { ok: true as const, data: { id: "pi_999", client_secret: "sk_test_999" } },
  prefetched: { risk: { items: [] }, policy: { items: [] } },
  expectEffects: [
    { kind: "Mutate" as const },
    { kind: "Send" as const, target: "topic.escrow_event" },
    { kind: "Cancel" as const },
    { kind: "Send" as const },
  ],
});

export const v1CheckoutFixture = () => ({
  name: "v1_checkout_upcasts_to_v2",
  golden: true,
  schemaVer: 1,
  state: null,
  message: "checkout_submitted" as const,
  payload: { order_id: "ord_v1", buyer_id: "acct_1", gross_cents: 10_000 },
  prefetched: { risk: { items: [{ account_id: "acct_1", blocked: 0, manual_review: 0, tier: "standard", row_epoch: 1 }] } },
  expectEffects: [
    { kind: "Mutate" as const },
    { kind: "Send" as const, target: "ledger.reserve" },
    { kind: "Cancel" as const },
    { kind: "Send" as const },
  ],
});

export const fraudRefundFixture = () => ({
  name: "fraud_refunds_captured_order",
  golden: true,
  state: {
    status: "captured" as const,
    buyer: { account_id: "acct_1", email: "a@b.com", tax_ref: "TX-1" },
    escrow: {
      psp_intent_id: "pi_cap_1",
      currency: "USD" as const,
      gross_cents: 25_000,
      splits: [{ merchant_id: "m_1", share_cents: 23_750, fee_bps: 500 }],
      receipt_blob: null,
    },
    approval_gate: null,
    meta: { last_corr_id: "corr_cap_1", turn_seq: 4 },
  },
  message: "fraud_flagged" as const,
  payload: { order_id: "ord_fraud_1", reason: "chargeback" },
  expectEffects: [
    { kind: "Cancel" as const },
    { kind: "Mutate" as const },
    { kind: "Io" as const },
    { kind: "Send" as const, target: "ledger.refund" },
  ],
});
