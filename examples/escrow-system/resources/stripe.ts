import { resource, s } from "@capcli/sdk";

export default resource("stripe")
  .http({
    base_url_ref: "endpoint://stripe_api",
    auth: { type: "bearer", vault_ref: "vault://stripe_sk" },
    rate_limit: { calls_per_min: 300, calls_per_month: 500_000 },
  })
  .openapi_lock({
    spec_sha256: "7b91c4e28a10f543d98120ce47ab3f618902dc41e89204ab11f37a89c2e410d3",
    ops: ["create_intent", "capture", "cancel_intent", "refund"],
  })
  .operations({
    create_intent: {
      method: "POST",
      path: "/payment_intents",
      delivery: "at_most_once",
      idempotency_header: "Idempotency-Key",
      req: s.object({ amount: s.int(), currency: s.literal("USD") }),
      res: s.object({ id: s.string(), client_secret: s.string().secret() }),
      sim_mock: { id: "pi_sim_100", client_secret: "sk_test_sim_secret" },
    },
    capture: {
      method: "POST",
      path: "/payment_intents/:id/capture",
      delivery: "idempotent",
      idempotency_header: "Idempotency-Key",
      req: s.object({ id: s.string(), amount_to_capture: s.int() }),
      res: s.object({ id: s.string(), status: s.string() }),
      sim_mock: { id: "pi_sim_100", status: "succeeded" },
    },
    cancel_intent: {
      method: "POST",
      path: "/payment_intents/:id/cancel",
      delivery: "idempotent",
      idempotency_header: "Idempotency-Key",
      req: s.object({ id: s.string() }),
      res: s.object({ id: s.string(), status: s.string() }),
      sim_mock: { id: "pi_sim_100", status: "canceled" },
    },
    refund: {
      method: "POST",
      path: "/refunds",
      delivery: "at_most_once",
      idempotency_header: "Idempotency-Key",
      req: s.object({ payment_intent: s.string() }),
      res: s.object({ id: s.string(), status: s.string() }),
      sim_mock: { id: "re_sim_100", status: "succeeded" },
    },
  })
  .webhook({
    signature_header: "stripe-signature",
    scheme: "stripe_v1",
    vault_ref: ["vault://stripe_whsec", "vault://stripe_whsec_next"],
    tolerance_seconds: 300,
    target: "escrow_order.stripe_webhook_captured",
    scope_key_from: "$.data.object.metadata.scope_key",
    partition_key_from: "$.data.object.metadata.order_id",
    payload_map: {
      order_id: "$.data.object.metadata.order_id",
      psp_intent_id: "$.data.object.id",
      captured_cents: "$.data.object.amount_received",
      webhook_ts: "$.created",
    },
  })
  .build();
