import { resource, s } from "@capcli/sdk";

export default resource("slack")
  .http({
    base_url_ref: "endpoint://slack_api",
    auth: { type: "bearer", vault_ref: "vault://slack_bot_token" },
    rate_limit: { calls_per_min: 60, calls_per_month: 50_000 },
  })
  .operations({
    post_message: {
      method: "POST",
      path: "/chat.postMessage",
      delivery: "idempotent",
      idempotency_header: "Idempotency-Key",
      req: s.object({ channel: s.string(), text: s.string() }),
      res: s.object({ ok: s.boolean(), ts: s.string().optional() }),
      sim_mock: { ok: true, ts: "1700000000.000100" },
    },
  })
  .build();
