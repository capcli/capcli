import { describe, expect, test } from "bun:test";
import { resource, s } from "../src/index.js";

describe("resource builder casing boundary", () => {
  test("snake_case inputs land in snake_case manifest spec", () => {
    const spec = resource("stripe")
      .http({
        base_url_ref: "endpoint://stripe_api",
        auth: { type: "bearer", vault_ref: "vault://stripe_sk" },
        rate_limit: { calls_per_min: 300, calls_per_month: 500_000 },
      })
      .openapi_lock({ spec_sha256: "7b91c4e28a10f543d98120ce47ab3f618902dc41e89204ab11f37a89c2e410d3", ops: ["capture"] })
      .operations({
        capture: {
          method: "POST",
          path: "/payment_intents/:id/capture",
          delivery: "idempotent",
          idempotency_header: "Idempotency-Key",
          req: s.object({ id: s.string() }),
          res: s.object({ id: s.string(), status: s.string() }),
          sim_mock: { id: "pi_sim_100", status: "succeeded" },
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
        payload_map: { order_id: "$.data.object.metadata.order_id" },
      })
      .build();
    expect(spec.http).toEqual({
      base_url_ref: "endpoint://stripe_api",
      auth: { type: "bearer", vault_ref: "vault://stripe_sk" },
      rate_limit: { calls_per_min: 300, calls_per_month: 500_000 },
    });
    expect(spec.openapi_lock?.spec_sha256).toStartWith("7b91c4e2");
    expect(spec.operations["capture"]?.idempotency_header).toBe("Idempotency-Key");
    expect(spec.operations["capture"]?.sim_mock).toEqual({ id: "pi_sim_100", status: "succeeded" });
    expect(spec.webhook?.signature_header).toBe("stripe-signature");
    expect(spec.webhook?.scope_key_from).toBe("$.data.object.metadata.scope_key");
    expect(spec.vault_refs).toEqual(["vault://stripe_sk", "vault://stripe_whsec", "vault://stripe_whsec_next"]);
  });

  test("camelCase builder inputs are rejected at the boundary", () => {
    const bad: unknown = resource("bad");
    if (typeof bad !== "object" || bad === null || !("http" in bad)) throw new Error("resource builder must expose http()");
    const http: unknown = bad.http;
    const isHttpFn = (value: unknown): value is (spec: unknown) => unknown => typeof value === "function";
    if (!isHttpFn(http)) throw new Error("resource builder must expose http()");
    const callHttp: (spec: unknown) => unknown = (spec) => http(spec);
    expect(() =>
      callHttp({
        baseUrlRef: "endpoint://bad",
        auth: { type: "bearer", vaultRef: "vault://bad" },
        rateLimit: { callsPerMin: 1, callsPerMonth: 1 },
      }),
    ).toThrow("unknown http key");
  });
});
