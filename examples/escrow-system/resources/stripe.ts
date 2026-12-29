import { resource, s } from "@capcli/sdk";

export default resource("stripe")
  .http({
    baseUrlRef: "endpoint://stripe_api",
    auth: { type: "bearer", vaultRef: "vault://stripe_sk" },
    rateLimit: { callsPerMin: 300, callsPerMonth: 500_000 },
  })
  .openapiLock({
    specSha256: "7b91c4e28a10f543d98120ce47ab3f618902dc41e89204ab11f37a89c2e410d3",
    ops: ["create_intent", "capture", "cancel_intent", "refund"],
  })
  .operations({
    create_intent: {
      method: "POST",
      path: "/payment_intents",
      delivery: "at_most_once",
      idempotencyHeader: "Idempotency-Key",
      req: s.object({ amount: s.int(), currency: s.literal("USD") }),
      res: s.object({ id: s.string(), client_secret: s.string().secret() }),
      simMock: { id: "pi_sim_100", client_secret: "sk_test_sim_secret" },
    },
    capture: {
      method: "POST",
      path: "/payment_intents/:id/capture",
      delivery: "idempotent",
      idempotencyHeader: "Idempotency-Key",
      req: s.object({ id: s.string(), amount_to_capture: s.int() }),
      res: s.object({ id: s.string(), status: s.string() }),
      simMock: { id: "pi_sim_100", status: "succeeded" },
    },
    cancel_intent: {
      method: "POST",
      path: "/payment_intents/:id/cancel",
      delivery: "idempotent",
      idempotencyHeader: "Idempotency-Key",
      req: s.object({ id: s.string() }),
      res: s.object({ id: s.string(), status: s.string() }),
      simMock: { id: "pi_sim_100", status: "canceled" },
    },
    refund: {
      method: "POST",
      path: "/refunds",
      delivery: "at_most_once",
      idempotencyHeader: "Idempotency-Key",
      req: s.object({ payment_intent: s.string() }),
      res: s.object({ id: s.string(), status: s.string() }),
      simMock: { id: "re_sim_100", status: "succeeded" },
    },
  })
  .webhook({
    signatureHeader: "stripe-signature",
    scheme: "stripe_v1",
    vaultRef: ["vault://stripe_whsec", "vault://stripe_whsec_next"],
    toleranceSeconds: 300,
    target: "escrow_order.stripe_webhook_captured",
    scopeKeyFrom: "$.data.object.metadata.scope_key",
    partitionKeyFrom: "$.data.object.metadata.order_id",
    payloadMap: {
      order_id: "$.data.object.metadata.order_id",
      psp_intent_id: "$.data.object.id",
      captured_cents: "$.data.object.amount_received",
      webhook_ts: "$.created",
    },
  })
  .build();
