export const highValueApprovalFixture = {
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
  payload: { ok: true, data: { id: "pi_999", client_secret: "sk_test_999" } },
  prefetched: { risk: { items: [] } },
  expectEffects: [
    { kind: "Mutate" as const },
    { kind: "Send" as const, target: "topic.escrow_event" },
    { kind: "Cancel" as const },
    { kind: "Send" as const },
  ],
};

export const v1CheckoutFixture = {
  name: "v1_checkout_upcasts_to_v2",
  golden: true,
  schemaVer: 1,
  state: null,
  message: "checkout_submitted" as const,
  payload: { order_id: "ord_v1", buyer_id: "acct_1", gross_cents: 10_000 },
  prefetched: { risk: { items: [] } },
  expectEffects: [
    { kind: "Mutate" as const },
    { kind: "Send" as const, target: "ledger.reserve" },
    { kind: "Cancel" as const },
    { kind: "Send" as const },
  ],
};
