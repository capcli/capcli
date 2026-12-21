const orderState = (
  status: "reserved" | "captured",
  accountId: string,
  pspId: string,
  gross: number,
  share: number,
  corr: string,
  seq: number,
) => ({
  status,
  buyer: { account_id: accountId, email: "a@b.com", tax_ref: "TX-1" },
  escrow: {
    psp_intent_id: pspId,
    currency: "USD" as const,
    gross_cents: gross,
    splits: [{ merchant_id: "m_1", share_cents: share, fee_bps: 500 }],
    receipt_blob: null,
  },
  approval_gate: null,
  meta: { last_corr_id: corr, turn_seq: seq },
});

const mutateSendCancelSend = (target: string) => [
  { kind: "Mutate" as const },
  { kind: "Send" as const, target },
  { kind: "Cancel" as const },
  { kind: "Send" as const },
];

export const highValueApprovalFixture = () => ({
  name: "high_value_parks_at_approval_gate",
  golden: true,
  state: orderState("reserved", "acct_9", "", 150_000, 142_500, "corr_1", 2),
  message: "stripe_intent_ready" as const,
  payload: { ok: true as const, data: { id: "pi_999", client_secret: "sk_test_999" } },
  prefetched: { risk: { items: [] }, policy: { items: [] } },
  expectEffects: mutateSendCancelSend("topic.escrow_event"),
});

export const v1CheckoutFixture = () => ({
  name: "v1_checkout_upcasts_to_v2",
  golden: true,
  schemaVer: 1,
  state: null,
  message: "checkout_submitted" as const,
  payload: { order_id: "ord_v1", buyer_id: "acct_1", gross_cents: 10_000 },
  prefetched: { risk: { items: [{ account_id: "acct_1", blocked: 0, manual_review: 0, tier: "standard", row_epoch: 1 }] } },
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
