import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createConnection } from "node:net";
import { DiagCode } from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import { planTurnFaultCore } from "../src/dispatch-plan-fault.core.js";
import { buildClaimedTurnContextCore } from "../src/dispatch-turn-context.core.js";
import { assertPreTurnPermitCore } from "../src/dispatch-turn.core.js";
import { startBunWebhookServerAdapter } from "../src/http.adapter.js";
import { resolveIoTargetUrlCore } from "../src/io.core.js";
import { decodeRegistryView } from "../src/registry-decode.core.js";
import type { SignalRow } from "../src/store.types.js";
import {
  type WebhookCryptoDeps,
  assertWebhookSignatureCore,
  buildWebhookSignaturePayloadCore,
  deriveWebhookDedupKeyCore,
  isWebhookJsonContentTypeCore,
} from "../src/webhook.core.js";

const signalRow = (overrides: Partial<SignalRow>): SignalRow => ({
  id: "sig_1",
  partition_key: null,
  target: "escrow_order:ord_1.checkout_submitted",
  target_cell: null,
  payload_ref: "{}",
  permit_id: "perm_leaf",
  root_id: "perm_root",
  scope_key: "tenant_acme",
  corr_id: "corr_1",
  causation_id: null,
  cancel_key: null,
  deliver_at: 1_000,
  idempotency_key: "idem_1",
  priority: "WORK",
  schema_ver: 1,
  precondition_json: null,
  taint: "clean",
  status: "leased",
  leased_until: null,
  attempts: 1,
  audit_meta_json: null,
  ...overrides,
});

describe("webhook ingress law", () => {
  const cryptoDeps: WebhookCryptoDeps = {
    hmacSha256Hex: (key, message) => createHmac("sha256", key).update(message).digest("hex"),
    hmacSha256Bytes: (key, message) => new Uint8Array(createHmac("sha256", Buffer.from(key)).update(message).digest()),
    timingSafeEqBuf: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
    decodeBase64: (encoded) => new Uint8Array(Buffer.from(encoded, "base64")),
    decodeHex: (encoded) => new Uint8Array(Buffer.from(encoded, "hex")),
    verifyEd25519: () => Promise.resolve(false),
  };
  const stripeHeaders = (ts: number, body: string, secret: string): Record<string, string> => ({
    "content-type": "application/json",
    "stripe-signature": `t=${ts},v1=${createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex")}`,
  });

  test("timestamp tolerance is symmetric and inclusive at 300s", async () => {
    const body = '{"id":"evt_1"}';
    const nowMs = 1_700_000_300_000;
    for (const offset of [-300, 300]) {
      const headers = stripeHeaders(1_700_000_300 + offset, body, "whsec_x");
      const signed = buildWebhookSignaturePayloadCore("stripe_v1", headers, body);
      await expect(
        assertWebhookSignatureCore({
          scheme: "stripe_v1",
          headers,
          signedPayload: signed,
          secrets: ["whsec_x"],
          toleranceSeconds: 300,
          nowMs,
          deps: cryptoDeps,
        }),
      ).resolves.toBeUndefined();
    }
    for (const offset of [-301, 301]) {
      const headers = stripeHeaders(1_700_000_300 + offset, body, "whsec_x");
      const signed = buildWebhookSignaturePayloadCore("stripe_v1", headers, body);
      await expect(
        assertWebhookSignatureCore({
          scheme: "stripe_v1",
          headers,
          signedPayload: signed,
          secrets: ["whsec_x"],
          toleranceSeconds: 300,
          nowMs,
          deps: cryptoDeps,
        }),
      ).rejects.toThrow("webhook timestamp outside tolerance");
    }
  });

  test("floored client timestamps keep near-boundary offsets on their side of tolerance under sub-second delay", async () => {
    const body = '{"id":"evt_1"}';
    for (const fracMs of [0, 250, 500, 750, 999]) {
      const clientMs = 1_700_000_300_000 + fracMs;
      for (const delayMs of [0, 100, 500, 999]) {
        for (const offset of [-298, 299]) {
          const headers = stripeHeaders(Math.floor(clientMs / 1_000) + offset, body, "whsec_x");
          const signed = buildWebhookSignaturePayloadCore("stripe_v1", headers, body);
          await expect(
            assertWebhookSignatureCore({
              scheme: "stripe_v1",
              headers,
              signedPayload: signed,
              secrets: ["whsec_x"],
              toleranceSeconds: 300,
              nowMs: clientMs + delayMs,
              deps: cryptoDeps,
            }),
          ).resolves.toBeUndefined();
        }
        for (const offset of [-301, 302]) {
          const headers = stripeHeaders(Math.floor(clientMs / 1_000) + offset, body, "whsec_x");
          const signed = buildWebhookSignaturePayloadCore("stripe_v1", headers, body);
          await expect(
            assertWebhookSignatureCore({
              scheme: "stripe_v1",
              headers,
              signedPayload: signed,
              secrets: ["whsec_x"],
              toleranceSeconds: 300,
              nowMs: clientMs + delayMs,
              deps: cryptoDeps,
            }),
          ).rejects.toThrow("webhook timestamp outside tolerance");
        }
      }
    }
  });

  test("dedup key is stable per event id and per signed delivery", () => {
    const body = '{"id":"evt_42","data":{}}';
    const first = deriveWebhookDedupKeyCore("stripe", {}, body, "100.body", sha256Hex);
    const retry = deriveWebhookDedupKeyCore("stripe", {}, body, "200.body", sha256Hex);
    expect(first).toBe("wh:stripe:evt:evt_42");
    expect(retry).toBe(first);
    const noEvent = deriveWebhookDedupKeyCore("stripe", {}, '{"data":{}}', "100.body", sha256Hex);
    const noEventRetry = deriveWebhookDedupKeyCore("stripe", {}, '{"data":{}}', "100.body", sha256Hex);
    const noEventLater = deriveWebhookDedupKeyCore("stripe", {}, '{"data":{}}', "101.body", sha256Hex);
    expect(noEventRetry).toBe(noEvent);
    expect(noEventLater).toBe(noEvent);
    const differentBody = deriveWebhookDedupKeyCore("stripe", {}, '{"data":{"x":1}}', "100.body", sha256Hex);
    expect(differentBody).not.toBe(noEvent);
    expect(deriveWebhookDedupKeyCore("stripe", { "webhook-id": "msg_1" }, body, "100.body", sha256Hex)).toBe("wh:stripe:evt:msg_1");
  });

  test("content type must be JSON", () => {
    expect(isWebhookJsonContentTypeCore({ "content-type": "application/json" })).toBe(true);
    expect(isWebhookJsonContentTypeCore({ "content-type": "application/json; charset=utf-8" })).toBe(true);
    expect(isWebhookJsonContentTypeCore({ "content-type": "application/vnd.api+json" })).toBe(true);
    expect(isWebhookJsonContentTypeCore({ "content-type": "text/plain" })).toBe(false);
    expect(isWebhookJsonContentTypeCore({})).toBe(false);
  });
});

describe("budget continuation law", () => {
  const ctxWith = (permitBudget: number, rootBudget: number, permitExpiresAt: number | null = 500) => {
    const base = buildClaimedTurnContextCore(
      signalRow({}),
      null,
      { cell: null, permit: null, rootPermit: null, corrTurnCount: 0, registryJson: null },
      { max_attempts: 3, max_call_egress_bytes: 65_536 },
    );
    return {
      ...base,
      permitRevoked: false,
      rootRevoked: false,
      permitScopeKey: "tenant_acme",
      permitBudget,
      rootBudget,
      permitExpiresAt,
    };
  };

  test("external initiation requires leaf budget and unexpired leaf", () => {
    expect(() => assertPreTurnPermitCore(ctxWith(0, 100, null), signalRow({}), 1_000)).toThrow("permit budget exhausted");
    expect(() => assertPreTurnPermitCore(ctxWith(5, 100), signalRow({}), 1_000)).toThrow("permit expired");
  });

  test("continuation runs on root pool despite leaf exhaustion and expiry", () => {
    const continuation = signalRow({ causation_id: "sig_parent" });
    expect(() => assertPreTurnPermitCore(ctxWith(0, 100), continuation, 1_000)).not.toThrow();
    expect(() => assertPreTurnPermitCore(ctxWith(0, 0), continuation, 1_000)).toThrow("permit budget exhausted");
  });

  test("engine fault refund returns continuation debit to root only", () => {
    const plan = planTurnFaultCore({
      signal: signalRow({ causation_id: "sig_parent" }),
      errorCode: DiagCode.E_WORKER_CRASH,
      culprit: "engine",
      reason: "boom",
      nowMs: 1_000,
      durationMs: 1,
      maxAttempts: 3,
      budgetDebited: true,
      sha256: sha256Hex,
    });
    expect(plan.refundBudgetPermitIds).toEqual(["perm_root"]);
    const externalPlan = planTurnFaultCore({
      signal: signalRow({}),
      errorCode: DiagCode.E_WORKER_CRASH,
      culprit: "engine",
      reason: "boom",
      nowMs: 1_000,
      durationMs: 1,
      maxAttempts: 3,
      budgetDebited: true,
      sha256: sha256Hex,
    });
    expect(externalPlan.refundBudgetPermitIds).toEqual(["perm_leaf", "perm_root"]);
  });
});

describe("webhook server metrics and bind policy", () => {
  const deps = {
    readCappedStream: async (stream: ReadableStream<Uint8Array> | null) => new Uint8Array(await new Response(stream).arrayBuffer()),
    nowMs: () => 1_000,
  };
  const onWebhook = () => Promise.resolve({ httpStatus: 202 as const });
  test("non-loopback metrics require bearer; loopback metrics are open", async () => {
    const server = await startBunWebhookServerAdapter({
      addr: "0.0.0.0:0",
      onWebhook,
      onMetrics: () => "metric 1\n",
      getMaxWebhookBytes: () => 1024,
      deps,
      opts: {
        allowPlaintextNonLoopback: true,
        metricsBearerToken: "metrics-secret",
      },
    });
    try {
      const port = server.addr.split(":").pop();
      expect((await fetch(`http://127.0.0.1:${port}/metrics`)).status).toBe(401);
      const ok = await fetch(`http://127.0.0.1:${port}/metrics`, { headers: { authorization: "Bearer metrics-secret" } });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toContain("metric 1");
    } finally {
      await server.stop();
    }
    const loopback = await startBunWebhookServerAdapter({
      addr: "127.0.0.1:0",
      onWebhook,
      onMetrics: () => "metric 2\n",
      getMaxWebhookBytes: () => 1024,
      deps,
    });
    try {
      expect((await fetch(`http://${loopback.addr}/metrics`)).status).toBe(200);
    } finally {
      await loopback.stop();
    }
  });
  test("plaintext non-loopback and https without TLS are refused", async () => {
    await expect(
      startBunWebhookServerAdapter({ addr: "0.0.0.0:0", onWebhook, onMetrics: () => "", getMaxWebhookBytes: () => 1024, deps }),
    ).rejects.toThrow("refusing plaintext non-loopback webhook bind");
    await expect(
      startBunWebhookServerAdapter({ addr: "https://127.0.0.1:0", onWebhook, onMetrics: () => "", getMaxWebhookBytes: () => 1024, deps }),
    ).rejects.toThrow("requires TLS");
  });
});

describe("io httpsOnly and registry root_only", () => {
  test("resolveIoTargetUrlCore enforces httpsOnly when derived from binding", () => {
    expect(resolveIoTargetUrlCore("https://api.example.com/v1", "/charge", {}, ["api.example.com"], { httpsOnly: true })).toContain(
      "https://api.example.com/v1/charge",
    );
    expect(() => resolveIoTargetUrlCore("http://api.example.com/v1", "/charge", {}, ["api.example.com"], { httpsOnly: true })).toThrow();
    expect(resolveIoTargetUrlCore("http://api.example.com/v1", "/charge", {}, ["api.example.com"])).toContain("http://");
  });
  test("decodeRegistryView passes root_only through and rejects non-boolean", () => {
    const raw = { key_col: "id", optional_params: [], fence_cols: ["id"], columns: [], root_only: true };
    expect(decodeRegistryView(raw).root_only).toBe(true);
    expect(decodeRegistryView({ key_col: "id", optional_params: [], fence_cols: [], columns: [] }).root_only).toBeUndefined();
    expect(() => decodeRegistryView({ ...raw, root_only: "yes" })).toThrow("root_only must be boolean");
  });
});

describe("webhook and metrics host, origin, and bearer grammar", () => {
  const deps = {
    readCappedStream: async (stream: ReadableStream<Uint8Array> | null) => new Uint8Array(await new Response(stream).arrayBuffer()),
    nowMs: () => 1_000,
  };
  const rawStatus = (port: number, request: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const socket = createConnection(port, "127.0.0.1", () => socket.write(request));
      let data = "";
      socket.on("data", (chunk) => {
        data += chunk.toString();
      });
      socket.on("end", () => resolve(Number(/HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0)));
      socket.on("error", reject);
    });
  test("evil Host and Origin are 403, legit webhook sender passes, metrics token is strict", async () => {
    const seen: string[] = [];
    const server = await startBunWebhookServerAdapter({
      addr: "127.0.0.1:0",
      onWebhook: async (resourceId) => {
        seen.push(resourceId);
        return { httpStatus: 202 as const };
      },
      onMetrics: () => "metric 1\n",
      getMaxWebhookBytes: () => 1024,
      deps,
      opts: { metricsBearerToken: "metrics-secret" },
    });
    try {
      const port = Number(server.addr.split(":").pop());
      const legit = await fetch(`http://127.0.0.1:${port}/webhooks/res1`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(legit.status).toBe(202);
      expect(seen).toEqual(["res1"]);
      const origin = await fetch(`http://127.0.0.1:${port}/webhooks/res1`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: "{}",
      });
      expect(origin.status).toBe(403);
      const body = "{}";
      expect(
        await rawStatus(
          port,
          `POST /webhooks/res1 HTTP/1.1\r\nHost: evil.example:${port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
        ),
      ).toBe(403);
      expect(await rawStatus(port, "GET /metrics HTTP/1.1\r\nHost: bad host!!\r\nConnection: close\r\n\r\n")).toBe(403);
      expect((await fetch(`http://127.0.0.1:${port}/metrics`)).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${port}/metrics`, { headers: { authorization: "metrics-secret" } })).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${port}/metrics`, { headers: { authorization: "Bearer  metrics-secret" } })).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${port}/metrics`, { headers: { authorization: "Bearer metrics-secret" } })).status).toBe(200);
    } finally {
      await server.stop();
    }
  });
});
