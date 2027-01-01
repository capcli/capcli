import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type ResourceSpec,
  type SchemaNode,
  normalizeIoReplyCore,
  parseHttpDateMsCore,
  utf8Bytes,
} from "@capcli/protocol";
import {
  decodeBase64,
  decodeHex,
  encodeBase64,
  generateEd25519KeyPairSync,
  hmacSha256Bytes,
  hmacSha256Hex,
  sha256Bytes,
  signEd25519Sync,
  timingSafeEqBytes,
} from "@capcli/runtime";
import type { IoHost } from "../src/driver.types.js";
import { executeIoSimCall } from "../src/io-sim.wire.js";
import {
  assertIoRateQuotaCore,
  buildIoRequestHeadersCore,
  classifyIoResponse,
  classifyIoTransportFaultCore,
  classifyMockOutboxSettlement,
  parseIoReqParamsCore,
  resolveIoTargetUrlCore,
  resolveOutboxEndpointCore,
} from "../src/io.core.js";
import {
  buildWebhookSignaturePayloadCore,
  deriveWebhookDedupKeyCore,
  extractWebhookFields,
  formatWebhookTarget,
  isWebhookJsonContentTypeCore,
} from "../src/webhook-parse.core.js";
import { type WebhookCryptoDeps, assertWebhookSignature } from "../src/webhook-verify.wire.js";

const str: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const idSchema: SchemaNode = { kind: "object", properties: { id: str }, required: ["id"], additional_properties: false, meta: {} };

const resource: ResourceSpec = {
  id: "probe",
  http: {
    base_url_ref: "endpoint://probe_api",
    auth: { type: "bearer", vault_ref: "vault://probe/key" },
    rate_limit: { calls_per_min: 600, calls_per_month: 10_000 },
  },
  operations: {
    echo: { method: "POST", path: "/echo/{id}", req: idSchema, res: idSchema, delivery: "idempotent", sim_mock: { id: "mocked" } },
  },
  vault_refs: ["vault://probe/key"],
};

const record = {
  row: {
    id: "out1",
    signal_id: "sig1",
    resource_id: "probe",
    op: "echo",
    scope_key: "tenant",
    req_json: JSON.stringify({ id: "hello" }),
    reply_to: "",
    idempotency_key: "idem1",
    attempts: 1,
    leased_until: 999999,
  },
  permitId: "",
  minCount: 0,
  monthCount: 0,
};

describe("civil date", () => {
  test("all three HTTP-date formats and invalid dates", () => {
    const expected = Date.UTC(2026, 11, 26, 10, 30, 0);
    expect(parseHttpDateMsCore("Sat, 26 Dec 2026 10:30:00 GMT")).toBe(expected);
    expect(parseHttpDateMsCore("Saturday, 26-Dec-26 10:30:00 GMT")).toBe(expected);
    expect(parseHttpDateMsCore("Sat Dec 26 10:30:00 2026")).toBe(expected);
    expect(parseHttpDateMsCore("Sat Dec  6 10:30:00 2026")).toBe(Date.UTC(2026, 11, 6, 10, 30, 0));
    expect(parseHttpDateMsCore("Friday, 26-Dec-69 10:30:00 GMT")).toBe(Date.UTC(2069, 11, 26, 10, 30, 0));
    expect(parseHttpDateMsCore("Thursday, 26-Dec-70 10:30:00 GMT")).toBe(Date.UTC(1970, 11, 26, 10, 30, 0));
    expect(parseHttpDateMsCore("not a date")).toBeNaN();
    expect(parseHttpDateMsCore("Sat, 32 Dec 2026 10:30:00 GMT")).toBeNaN();
    expect(parseHttpDateMsCore("Sat, 26 Dec 2026 24:30:00 GMT")).toBeNaN();
    expect(parseHttpDateMsCore("Sat, 29 Feb 2025 10:30:00 GMT")).toBeNaN();
    expect(parseHttpDateMsCore("Thu, 29 Feb 2024 10:30:00 GMT")).toBe(Date.UTC(2024, 1, 29, 10, 30, 0));
    expect(parseHttpDateMsCore("Sat, 31 Apr 2026 10:30:00 GMT")).toBeNaN();
    expect(parseHttpDateMsCore("Sat, 26 Dec 2026 10:30:61 GMT")).toBeNaN();
    expect(parseHttpDateMsCore("Sat, 26 Dec 2026 10:60:00 GMT")).toBeNaN();
    expect(parseHttpDateMsCore("Sat, 00 Dec 2026 10:30:00 GMT")).toBeNaN();
    expect(parseHttpDateMsCore("  Sat, 26 Dec 2026 10:30:00 GMT  ")).toBe(expected);
  });
});

describe("io core target url", () => {
  test("resolve success, wildcard allowlist, loopback, unsafe inputs", () => {
    expect(resolveIoTargetUrlCore("https://api.example.com/v1", "/echo/{id}", { id: "a b" }, ["api.example.com"])).toBe(
      "https://api.example.com/v1/echo/a%20b",
    );
    expect(resolveIoTargetUrlCore("https://sub.example.com", "/x", {}, ["*.example.com"])).toContain("sub.example.com");
    expect(() => resolveIoTargetUrlCore("https://example.com", "/x", {}, ["*.example.com"])).toThrow("not in egress_hosts");
    expect(() => resolveIoTargetUrlCore("https://api.example.com", "/x", {}, ["other.example.com"])).toThrow("not in egress_hosts");
    expect(resolveIoTargetUrlCore("http://127.0.0.1:8080/base", "/x", {}, ["127.0.0.1"], { allow_loopback: true })).toBe(
      "http://127.0.0.1:8080/base/x",
    );
    expect(() =>
      resolveIoTargetUrlCore("http://127.0.0.1:8080", "/x", {}, ["127.0.0.1"], { allow_loopback: true, https_only: true }),
    ).toThrow("blocked egress protocol");
    expect(() => resolveIoTargetUrlCore("http://user:pass@127.0.0.1:8080", "/x", {}, ["127.0.0.1"], { allow_loopback: true })).toThrow(
      "embed credentials",
    );
    expect(() => resolveIoTargetUrlCore("not a url", "/x", {}, ["x"], { allow_loopback: true })).toThrow();
    expect(() => resolveIoTargetUrlCore("https://api.example.com", "//evil.example.com/x", {}, ["api.example.com"])).toThrow("unsafe path");
    expect(() => resolveIoTargetUrlCore("https://api.example.com", "https://evil.example.com/x", {}, ["api.example.com"])).toThrow(
      "unsafe path",
    );
    expect(() => resolveIoTargetUrlCore("https://api.example.com", "/echo/{id}", {}, ["api.example.com"])).toThrow("missing path param");
    expect(() => resolveIoTargetUrlCore("https://api.example.com", "/echo/{id}", { id: null }, ["api.example.com"])).toThrow(
      "missing path param",
    );
    expect(() => resolveIoTargetUrlCore("https://api.example.com", "/echo/{id}", { id: "a/b" }, ["api.example.com"])).toThrow(
      "unsafe path param",
    );
    expect(() => resolveIoTargetUrlCore("https://api.example.com", "/echo/{id}", { id: ".." }, ["api.example.com"])).toThrow(
      "unsafe path param",
    );
    expect(() => resolveIoTargetUrlCore("https://api.example.com", "/echo/{id}", { id: "a\r\nb" }, ["api.example.com"])).toThrow(
      "unsafe path param",
    );
  });
  test("reply, params, headers", () => {
    expect(normalizeIoReplyCore(true)).toEqual({ ok: true, data: null });
    expect(normalizeIoReplyCore(true, { id: "x" }, undefined, 200, "io1")).toEqual({
      ok: true,
      data: { id: "x" },
      http_status: 200,
      io_id: "io1",
    });
    expect(normalizeIoReplyCore(false)).toEqual({ ok: false, error_code: DiagCode.E_IO_UPSTREAM });
    expect(normalizeIoReplyCore(false, undefined, DiagCode.E_IO_RATE_LIMIT, 429)).toEqual({
      ok: false,
      error_code: DiagCode.E_IO_RATE_LIMIT,
      http_status: 429,
    });
    expect(parseIoReqParamsCore('{"id":"x"}')).toEqual({ id: "x" });
    expect(() => parseIoReqParamsCore('["x"]')).toThrow("must be object");
    const secrets = { "vault://probe/key": "s3cret" };
    expect(
      buildIoRequestHeadersCore(
        { type: "bearer", vault_ref: "vault://probe/key" },
        secrets,
        "Idempotency-Key",
        "idem1",
        hmacSha256Hex,
        encodeBase64,
      ),
    ).toEqual({
      "content-type": "application/json",
      authorization: "Bearer s3cret",
      "idempotency-key": "idem1",
    });
    expect(
      buildIoRequestHeadersCore(
        { type: "basic", vault_ref: "vault://probe/key" },
        secrets,
        undefined,
        "idem1",
        hmacSha256Hex,
        encodeBase64,
      )["authorization"],
    ).toBe(`Basic ${encodeBase64(utf8Bytes("s3cret"))}`);
    expect(
      buildIoRequestHeadersCore({ type: "hmac", vault_ref: "vault://probe/key" }, secrets, undefined, "idem1", hmacSha256Hex, encodeBase64)[
        "x-signature"
      ],
    ).toBe(hmacSha256Hex("s3cret", "idem1"));
    expect(() =>
      buildIoRequestHeadersCore({ type: "bearer", vault_ref: "vault://missing" }, secrets, undefined, "i", hmacSha256Hex, encodeBase64),
    ).toThrow("missing vault secret");
    expect(() =>
      buildIoRequestHeadersCore(
        { type: "bearer", vault_ref: "vault://probe/key" },
        { "vault://probe/key": "bad\r\nsecret" },
        undefined,
        "i",
        hmacSha256Hex,
        encodeBase64,
      ),
    ).toThrow("CRLF");
    expect(() =>
      buildIoRequestHeadersCore(
        { type: "bearer", vault_ref: "vault://probe/key" },
        secrets,
        undefined,
        "bad\nkey",
        hmacSha256Hex,
        encodeBase64,
      ),
    ).toThrow("CRLF");
  });
  test("classify response, quota, endpoint, transport fault", () => {
    const now = 1_000_000;
    expect(classifyIoResponse(200, "idempotent", now, null)).toEqual({ status: "done", http_status: 200 });
    expect(classifyMockOutboxSettlement({ status: 200, delivery: "idempotent", nowMs: now, body: { id: "x" }, outboxId: "o1" })).toEqual({
      status: "done",
      http_status: 200,
      reply_payload: { ok: true, data: { id: "x" }, http_status: 200, io_id: "o1" },
    });
    expect(
      classifyMockOutboxSettlement({ status: 503, delivery: "idempotent", nowMs: now, attempts: 1, maxAttempts: 3, outboxId: "o1" }),
    ).toEqual({
      status: "retry",
      http_status: 503,
      error_code: DiagCode.E_IO_UPSTREAM,
      next_deliver_at: now + 5000,
    });
    expect(classifyMockOutboxSettlement({ status: 503, delivery: "at_most_once", nowMs: now, outboxId: "o1" })).toEqual({
      status: "ambiguous",
      http_status: 503,
      error_code: DiagCode.E_IO_AMBIGUOUS,
    });
    expect(classifyMockOutboxSettlement({ status: 400, delivery: "idempotent", nowMs: now, outboxId: "o1" })).toEqual({
      status: "failed",
      http_status: 400,
      error_code: DiagCode.E_IO_UPSTREAM,
      reply_payload: { ok: false, error_code: DiagCode.E_IO_UPSTREAM, http_status: 400, io_id: "o1" },
    });
    expect(
      classifyMockOutboxSettlement({
        status: 429,
        delivery: "idempotent",
        nowMs: now,
        retryAfterHeader: "2",
        attempts: 3,
        maxAttempts: 3,
        outboxId: "o1",
      }),
    ).toEqual({
      status: "failed",
      http_status: 429,
      error_code: DiagCode.E_IO_RATE_LIMIT,
      reply_payload: { ok: false, error_code: DiagCode.E_IO_RATE_LIMIT, http_status: 429, io_id: "o1" },
    });
    expect(classifyIoResponse(429, "idempotent", now, "2").next_deliver_at).toBe(now + 2000);
    expect(classifyIoResponse(429, "idempotent", now, null).next_deliver_at).toBe(now + 5000);
    expect(classifyIoResponse(429, "idempotent", now, "garbage").next_deliver_at).toBe(now + 5000);
    expect(classifyIoResponse(429, "idempotent", now, "0").next_deliver_at).toBe(now + 1000);
    expect(classifyIoResponse(429, "idempotent", now, "99999").next_deliver_at).toBe(now + 300_000);
    const retryDate = new Date(now + 10_000).toUTCString();
    expect(classifyIoResponse(503, "idempotent", now, retryDate).next_deliver_at).toBe(now + 10_000);
    expect(classifyIoResponse(503, "at_most_once", now, null).status).toBe("ambiguous");
    expect(classifyIoResponse(404, "idempotent", now, null).status).toBe("failed");
    expect(() => assertIoRateQuotaCore(600, 0, 600, 10_000)).toThrow("quota exceeded");
    expect(() => assertIoRateQuotaCore(0, 10_000, 600, 10_000)).toThrow("quota exceeded");
    assertIoRateQuotaCore(0, 0, 600, 10_000);
    expect(
      resolveOutboxEndpointCore(
        record,
        { probe: resource },
        { probe_api: { base_url: "https://api.example.com", egress_hosts: ["api.example.com"] } },
        "sandbox",
      ).binding.base_url,
    ).toBe("https://api.example.com");
    expect(resolveOutboxEndpointCore(record, { probe: resource }, {}, "mock").binding.base_url).toBe("https://mock.invalid");
    expect(resolveOutboxEndpointCore(record, { probe: resource }, {}, "dry-run").binding.base_url).toBe("https://mock.invalid");
    expect(() => resolveOutboxEndpointCore(record, { probe: resource }, {}, "sandbox")).toThrow("missing endpoint binding");
    expect(() => resolveOutboxEndpointCore(record, {}, {}, "sandbox")).toThrow("unknown resource");
    expect(classifyIoTransportFaultCore({ delivery: "at_most_once", attempts: 1, maxAttempts: 3, nowMs: now, outboxId: "o1" }).status).toBe(
      "ambiguous",
    );
    expect(classifyIoTransportFaultCore({ delivery: "idempotent", attempts: 3, maxAttempts: 3, nowMs: now, outboxId: "o1" }).status).toBe(
      "failed",
    );
    const retry = classifyIoTransportFaultCore({ delivery: "idempotent", attempts: 2, maxAttempts: 3, nowMs: now, outboxId: "o1" });
    expect(retry.status).toBe("retry");
    expect(retry.next_deliver_at).toBe(now + 2000);
  });
});

const deps: WebhookCryptoDeps = {
  hmacSha256Hex,
  hmacSha256Bytes,
  timingSafeEqBuf: timingSafeEqBytes,
  decodeBase64,
  decodeHex,
  verify_ed25519_sig: async (publicKey, signedPayload, signature) => {
    const { verifyEd25519Sync } = await import("@capcli/runtime");
    return verifyEd25519Sync(publicKey, signedPayload, encodeBase64(signature));
  },
};

describe("webhook core", () => {
  test("signature payloads per scheme", () => {
    expect(buildWebhookSignaturePayloadCore("hmac_sha256", { "x-signature-timestamp": "123" }, "body")).toBe("123.body");
    expect(() => buildWebhookSignaturePayloadCore("hmac_sha256", {}, "body")).toThrow("missing hmac timestamp");
    expect(buildWebhookSignaturePayloadCore("stripe_v1", { "stripe-signature": "t=123,v1=abc" }, "body")).toBe("123.body");
    expect(() => buildWebhookSignaturePayloadCore("stripe_v1", {}, "body")).toThrow("missing stripe timestamp");
    expect(buildWebhookSignaturePayloadCore("rfc_standard", { "webhook-id": "evt1", "webhook-timestamp": "123" }, "body")).toBe(
      "evt1.123.body",
    );
    expect(() => buildWebhookSignaturePayloadCore("rfc_standard", { "webhook-id": "evt1" }, "body")).toThrow("missing standard");
    expect(buildWebhookSignaturePayloadCore("ed25519", { "x-signature-timestamp": "123" }, "body")).toBe("123.body");
    expect(buildWebhookSignaturePayloadCore("ed25519", { "webhook-timestamp": "456" }, "body")).toBe("456.body");
    expect(() => buildWebhookSignaturePayloadCore("ed25519", {}, "body")).toThrow("missing ed25519 timestamp");
  });
  test("extract fields, content type, dedup key, target", () => {
    const body = JSON.stringify({ tenant: "acme", order: { id: 42 }, note: "hi" });
    expect(extractWebhookFields(body, undefined, "$.tenant", "$.order.id")).toEqual({
      scopeKey: "acme",
      partitionKey: "42",
      payload: { tenant: "acme", order: { id: 42 }, note: "hi" },
    });
    expect(extractWebhookFields(body, "fixed", undefined, undefined, { orderId: "$.order.id", missing: "$.nope" })).toEqual({
      scopeKey: "fixed",
      payload: { orderId: 42, missing: null },
    });
    expect(extractWebhookFields(body).scopeKey).toBe("");
    expect(() => extractWebhookFields('["x"]')).toThrow("must be JSON object");
    expect(isWebhookJsonContentTypeCore({ "content-type": "application/json; charset=utf-8" })).toBe(true);
    expect(isWebhookJsonContentTypeCore({ "Content-Type": "application/vnd.api+json" })).toBe(true);
    expect(isWebhookJsonContentTypeCore({ "content-type": "text/plain" })).toBe(false);
    expect(isWebhookJsonContentTypeCore({})).toBe(false);
    const sha = (text: string): string => sha256Bytes(utf8Bytes(text));
    expect(deriveWebhookDedupKeyCore("res", { "webhook-id": "evt9" }, "{}", sha, "rfc_standard")).toBe("wh:res:evt:evt9");
    expect(deriveWebhookDedupKeyCore("res", { "webhook-id": "evt9" }, "{}", sha, "hmac_sha256")).toContain("wh:res:sig:");
    expect(deriveWebhookDedupKeyCore("res", {}, '{"id":"evt1"}', sha)).toBe("wh:res:evt:evt1");
    expect(deriveWebhookDedupKeyCore("res", {}, '{"id":7}', sha)).toBe("wh:res:evt:7");
    expect(deriveWebhookDedupKeyCore("res", {}, '{"other":1}', sha)).toContain("wh:res:sig:");
    expect(deriveWebhookDedupKeyCore("res", {}, "not json", sha)).toContain("wh:res:sig:");
    expect(formatWebhookTarget("orders.create")).toBe("orders.create");
    expect(formatWebhookTarget("orders.create", "tenant1")).toBe("orders:tenant1.create");
    expect(formatWebhookTarget("orders.create", "")).toBe("orders.create");
  });
  test("signature verification all schemes", async () => {
    const nowMs = 1_800_000_000_000;
    const ts = String(nowMs / 1000);
    const body = '{"id":"evt1"}';
    const hmacSig = hmacSha256Hex("whsec", `${ts}.${body}`);
    await assertWebhookSignature({
      scheme: "hmac_sha256",
      headers: { "x-hub-signature-256": `sha256=${hmacSig}`, "x-signature-timestamp": ts },
      signedPayload: `${ts}.${body}`,
      secrets: ["whsec"],
      toleranceSeconds: 300,
      nowMs,
      deps,
    });
    await expect(
      assertWebhookSignature({
        scheme: "hmac_sha256",
        headers: { "x-signature-timestamp": ts },
        signedPayload: `${ts}.${body}`,
        secrets: ["whsec"],
        toleranceSeconds: 300,
        nowMs,
        deps,
      }),
    ).rejects.toThrow("invalid webhook signature");
    await expect(
      assertWebhookSignature({
        scheme: "hmac_sha256",
        headers: { "x-signature-timestamp": ts },
        signedPayload: `${ts}.${body}`,
        secrets: [],
        toleranceSeconds: 300,
        nowMs,
        deps,
      }),
    ).rejects.toThrow("missing webhook secret");
    const stripePayload = `${ts}.${body}`;
    const stripeSig = hmacSha256Hex("whsec", stripePayload);
    await assertWebhookSignature({
      scheme: "stripe_v1",
      headers: { "stripe-signature": `t=${ts},v1=${stripeSig},v0=ignored,badpart` },
      signedPayload: stripePayload,
      secrets: ["whsec"],
      toleranceSeconds: 300,
      nowMs,
      deps,
    });
    await expect(
      assertWebhookSignature({
        scheme: "stripe_v1",
        headers: { "stripe-signature": `t=${Number(ts) - 10_000},v1=${stripeSig}` },
        signedPayload: stripePayload,
        secrets: ["whsec"],
        toleranceSeconds: 300,
        nowMs,
        deps,
      }),
    ).rejects.toThrow("outside tolerance");
    const rfcSecretBytes = utf8Bytes("rfc-secret-bytes-123456");
    const rfcSecret = `whsec_${encodeBase64(rfcSecretBytes)}`;
    const rfcPayload = `evt1.${ts}.${body}`;
    const rfcSig = encodeBase64(hmacSha256Bytes(rfcSecretBytes, rfcPayload));
    await assertWebhookSignature({
      scheme: "rfc_standard",
      headers: { "webhook-timestamp": ts, "webhook-signature": `v1,${rfcSig}` },
      signedPayload: rfcPayload,
      secrets: [rfcSecret],
      toleranceSeconds: 300,
      nowMs,
      deps,
    });
    await expect(
      assertWebhookSignature({
        scheme: "rfc_standard",
        headers: { "webhook-timestamp": ts, "webhook-signature": "v2,abc" },
        signedPayload: rfcPayload,
        secrets: [rfcSecret],
        toleranceSeconds: 300,
        nowMs,
        deps,
      }),
    ).rejects.toThrow("invalid webhook signature");
    const pair = generateEd25519KeyPairSync();
    const edPayload = `${ts}.${body}`;
    const edSig = signEd25519Sync(pair.privateKeyPem, edPayload);
    await assertWebhookSignature({
      scheme: "ed25519",
      headers: { "x-signature-timestamp": ts, "x-signature-ed25519": edSig },
      signedPayload: edPayload,
      secrets: [pair.publicKeyBase64],
      toleranceSeconds: 300,
      nowMs,
      deps,
    });
    await expect(
      assertWebhookSignature({
        scheme: "ed25519",
        headers: { "x-signature-timestamp": ts },
        signedPayload: edPayload,
        secrets: [pair.publicKeyBase64],
        toleranceSeconds: 300,
        nowMs,
        deps,
      }),
    ).rejects.toThrow("invalid webhook signature");
  });
});

describe("io sim call", () => {
  const host = (settled: unknown[]): IoHost => ({
    settle: (id, result) => {
      settled.push({ id, result });
    },
    authorizeOutbox: async () => ({ authorized: true }),
    vaultSecrets: () => ({}),
    leakFormsCache: new Map(),
    limits: () => DEFAULT_SYSTEM_LIMITS,
    env: () => "dev",
  });
  test("mock success, dry-run, missing mock, schema mismatch", async () => {
    const settled: unknown[] = [];
    const opSpec = resource.operations["echo"];
    if (opSpec === undefined) throw new Error("echo operation missing");
    const mock = await executeIoSimCall({ host: host(settled), record, spec: resource, opSpec, simMode: "mock", nowMs: 1000 });
    expect(mock.result.status).toBe("done");
    const dry = await executeIoSimCall({ host: host(settled), record, spec: resource, opSpec, simMode: "dry-run", nowMs: 1000 });
    expect(dry.result.status).toBe("done");
    expect(settled.length).toBe(2);
    const { sim_mock: _omit, ...noMock } = opSpec;
    await expect(
      executeIoSimCall({ host: host([]), record, spec: resource, opSpec: noMock, simMode: "mock", nowMs: 1000 }),
    ).rejects.toThrow("missing sim_mock");
    await expect(
      executeIoSimCall({
        host: host([]),
        record,
        spec: resource,
        opSpec: { ...opSpec, sim_mock: { id: 5 } },
        simMode: "mock",
        nowMs: 1000,
      }),
    ).rejects.toThrow();
  });
});
