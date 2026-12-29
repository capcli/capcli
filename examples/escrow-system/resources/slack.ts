import { resource, s } from "@capcli/sdk";

export default resource("slack")
  .http({
    baseUrlRef: "endpoint://slack_api",
    auth: { type: "bearer", vaultRef: "vault://slack_bot_token" },
    rateLimit: { callsPerMin: 60, callsPerMonth: 50_000 },
  })
  .operations({
    post_message: {
      method: "POST",
      path: "/chat.postMessage",
      delivery: "idempotent",
      idempotencyHeader: "Idempotency-Key",
      req: s.object({ channel: s.string(), text: s.string() }),
      res: s.object({ ok: s.boolean(), ts: s.string().optional() }),
      simMock: { ok: true, ts: "1700000000.000100" },
    },
  })
  .build();
