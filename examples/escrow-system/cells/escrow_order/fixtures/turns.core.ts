import type { Effect } from "@capcli/protocol";
import type { Views } from "@capcli/sdk";
import { int } from "@capcli/sdk";
import type { EscrowOrderState } from "../src/logic.core.js";

const orderState = (
  status: "reserved" | "captured",
  accountId: string,
  pspId: string,
  gross: number,
  corr: string,
  seq: number,
): EscrowOrderState => ({
  status,
  buyer: { account_id: accountId, email: "a@b.c", tax_ref: "T1" },
  escrow: {
    psp_intent_id: pspId,
    currency: "USD",
    gross_cents: int(gross),
    splits: [{ merchant_id: "m1", share_cents: int((gross * 95) / 100), fee_bps: int(500) }],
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
  state: orderState("reserved", "a9", "", 150_000, "c1", 2),
  message: "stripe_intent_ready" as const,
  payload: { ok: true as const, data: { id: "pi_9", client_secret: "s9" } },
  prefetched: { risk: { items: [] as const }, policy: { items: [] as const } },
  expect_effects: mutateSendCancelSend("topic.escrow_event"),
});

export const v1CheckoutFixture = () => ({
  name: "v1_upcast",
  golden: true,
  schema_ver: 1,
  state: null,
  message: "checkout_submitted" as const,
  payload: { order_id: "o1", buyer_id: "a1", gross_cents: int(10_000) },
  prefetched: {
    risk: {
      items: [
        { account_id: "a1", blocked: int(0), manual_review: int(0), tier: "vip", row_epoch: int(1) },
      ] satisfies readonly Views["buyer_risk_profile"]["row"][],
    },
  },
  expect_effects: mutateSendCancelSend("ledger.reserve"),
});

export const fraudRefundFixture = () => ({
  name: "fraud_refund",
  golden: true,
  state: orderState("captured", "a1", "pi_1", 25_000, "c2", 4),
  message: "fraud_flagged" as const,
  payload: { order_id: "o2", reason: "fraud" },
  expect_effects: [
    { kind: "Cancel" as const },
    { kind: "Mutate" as const },
    { kind: "Io" as const },
    { kind: "Send" as const, target: "ledger.refund" },
  ],
});
