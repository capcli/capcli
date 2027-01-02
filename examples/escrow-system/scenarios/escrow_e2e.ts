import { int, scenario } from "@capcli/sdk";

const STRIPE_CAPTURE_OK = { id: "pi_sim_100", status: "succeeded" };
const STRIPE_INTENT_OK = { id: "pi_sim_100", client_secret: "sk_test_sim_secret" };

const checkoutOrder = (orderId: string, grossCents: number) => ({
  order_id: orderId,
  buyer_account_id: "acct_1",
  buyer_email: "buyer@acme.test",
  buyer_tax_ref: "TAX-99",
  gross_cents: int(grossCents),
  merchants: [{ merchant_id: "m_1", bps: int(10_000) }],
  invoice_pdf_blob: null,
});

export default scenario("escrow_lifecycle_full")
  .scope("tenant_acme")
  .run(async (t) => {
    await t.emit("buyer_profile:acct_1.upsert", {
      account_id: "acct_1",
      blocked: false,
      manual_review: false,
      tier: "standard",
    });
    await t.drain();

    t.mockIo("slack", "post_message", { ok: true, ts: "1700000000.1" });

    await t.emit("escrow_order:ord_low.checkout_submitted", checkoutOrder("ord_low", 25_000));
    await t.drain();
    t.assertCell("escrow_order", "ord_low", (st) => st?.status === "captured");
    t.assertCell("ledger", "ord_low", (st) => st?.status === "committed" && st.amount_cents === 25_000);

    await t.emit("escrow_order:ord_high.checkout_submitted", checkoutOrder("ord_high", 150_000));
    await t.drain();
    t.assertCell("escrow_order", "ord_high", (st) => st?.status === "awaiting_approval");
    t.advanceClockMs(86_400_001);
    await t.drain();
    t.assertCell("escrow_order", "ord_high", (st) => st?.status === "failed");
    t.assertCell("ledger", "ord_high", (st) => st?.status === "released" && st.amount_cents === 0);

    t.mockIoSequence("stripe", "capture", [
      { status: 429, headers: { "retry-after": "5" } },
      { status: 200, body: STRIPE_CAPTURE_OK },
    ]);
    await t.emit("escrow_order:ord_429.checkout_submitted", checkoutOrder("ord_429", 18_000));
    await t.drain();
    t.assertCell("escrow_order", "ord_429", (st) => st?.status === "reserved");
    t.advanceClockMs(5_001);
    await t.drain();
    t.assertCell("escrow_order", "ord_429", (st) => st?.status === "captured");
    t.mockIo("stripe", "capture", STRIPE_CAPTURE_OK);

    t.mockIoFault("stripe", "create_intent", { kind: "timeout_post_egress" });
    await t.emit("escrow_order:ord_amb.checkout_submitted", checkoutOrder("ord_amb", 19_000));
    await t.drain();
    t.advanceClockMs(30_000);
    await t.drain();
    t.assertCell("escrow_order", "ord_amb", (st) => st?.status === "reserved");
    t.reconcileIo("stripe", "create_intent", "ok", { id: "pi_amb_1", client_secret: "sk_test_amb" });
    await t.drain();
    t.assertCell("escrow_order", "ord_amb", (st) => st?.status === "captured");
    t.mockIo("stripe", "create_intent", STRIPE_INTENT_OK);

    t.mockIo("stripe", "create_intent", { id: "pi_wh_1", client_secret: "sk_test_wh" });
    await t.emit("escrow_order:ord_wh.checkout_submitted", checkoutOrder("ord_wh", 12_000));
    await t.drain({ hold_io: [["stripe", "capture"]] });
    const webhookBody = {
      id: "evt_wh_1",
      created: Math.floor(t.nowMs() / 1000),
      data: {
        object: {
          id: "pi_wh_1",
          amount_received: 12_000,
          metadata: { scope_key: "tenant_acme", order_id: "ord_wh" },
        },
      },
    };
    await t.injectWebhook("stripe", webhookBody);
    await t.injectWebhook("stripe", webhookBody);
    await t.drain();
    t.advanceClockMs(25_000);
    await t.drain();
    t.assertCell("escrow_order", "ord_wh", (st) => st?.status === "webhook_received");
    await t.assertDenied(
      () => t.emitUntrusted("escrow_order:ord_wh.reconcile_webhook", { psp_intent_id: "pi_wh_1", decision: "commit" }),
      "E_TAINT_REJECTED",
    );
    await t.emit("escrow_order:ord_wh.reconcile_webhook", { psp_intent_id: "pi_wh_1", decision: "commit" });
    await t.drain();
    t.assertCell("escrow_order", "ord_wh", (st) => st?.status === "captured");

    await t.emit("risk_policy.configure", { high_value_cents: int(50_000), freeze_captures: false });
    await t.drain();
    t.assertCell("risk_policy", "_singleton", (st) => st?.high_value_cents === 50_000);
    await t.emit("escrow_order:ord_policy.checkout_submitted", checkoutOrder("ord_policy", 60_000));
    await t.drain();
    t.assertCell("escrow_order", "ord_policy", (st) => st?.status === "awaiting_approval");
    await t.emit("risk_policy.reset", {});
    await t.drain();
    t.assertCell("risk_policy", "_singleton", (st) => st === null);

    await t.emit("escrow_order:ord_low.fraud_flagged", { order_id: "ord_low", reason: "chargeback" });
    await t.drain();
    t.assertCell("escrow_order", "ord_low", (st) => st?.status === "disputed");
    t.assertCell("ledger", "ord_low", (st) => st?.status === "refunded" && st.amount_cents === 0);

    const acmeQueue = t.query("escrow_queue", { limit: 10 });
    t.assert(acmeQueue.items.length >= 4, "expected tenant_acme orders");
    t.asScope("tenant_other", (other) => {
      const foreignRows = other.query("buyer_risk_profile", { account_id: "*", limit: 10 });
      const foreignQueue = other.query("escrow_queue", { limit: 10 });
      t.assert(foreignRows.items.length === 0 && foreignQueue.items.length === 0, "cross-tenant view leak");
    });
  });
