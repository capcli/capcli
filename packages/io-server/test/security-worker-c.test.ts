import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SYSTEM_LIMITS, DiagCode, type IoExecutionResult, type ResourceSpec, type SchemaNode } from "@capcli/protocol";
import { hmacSha256Hex, sha256Hex } from "@capcli/runtime";
import type { IoHost } from "../src/driver.types.js";
import { classifyIoResponse } from "../src/io.core.js";
import { executeIoOutboxItem, runIoOutboxTick } from "../src/io.wire.js";
import { buildSecretLeakFormsCore, findVaultLeak, redactVaultFormsCore } from "../src/secret-leak.core.js";
import { createVaultCacheCore } from "../src/vault-policy.core.js";
import { resolveAllVaultLeakForms, writeVaultSecret } from "../src/vault.wire.js";
import { deriveWebhookDedupKeyCore } from "../src/webhook-parse.core.js";
import { handleWebhookIngress } from "../src/webhook.wire.js";

const formsOf = (...secrets: readonly string[]) => secrets.map(buildSecretLeakFormsCore);
const idSchema: SchemaNode = {
  kind: "object",
  properties: { id: { kind: "primitive", primitive: "string", meta: {} } },
  required: ["id"],
  additional_properties: false,
  meta: {},
};
const spec: ResourceSpec = {
  id: "probe",
  http: {
    base_url_ref: "endpoint://probe_api",
    auth: { type: "bearer", vault_ref: "vault://probe/key" },
    rate_limit: { calls_per_min: 600, calls_per_month: 10_000 },
  },
  operations: {
    echo: { method: "GET", path: "/echo", req: idSchema, res: idSchema, delivery: "idempotent", sim_mock: { id: "mocked" } },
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
const servers: ReturnType<typeof Bun.serve>[] = [];
const roots: string[] = [];
afterAll(async () => {
  for (const server of servers) await server.stop(true);
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("worker c io regressions", () => {
  test("P1-7 re-authorizes every redirect hop and revoke before second connect blocks it", async () => {
    let hits = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        hits += 1;
        return new URL(req.url).pathname === "/echo"
          ? new Response(null, { status: 302, headers: { location: "/end" } })
          : Response.json({ id: "end" });
      },
    });
    servers.push(upstream);
    let authorizations = 0;
    const settled: IoExecutionResult[] = [];
    const host: IoHost = {
      settle: (_id, result) => {
        settled.push(result);
      },
      authorizeOutbox: async () => {
        authorizations += 1;
        return authorizations === 1 ? { authorized: true } : { authorized: false, error_code: DiagCode.E_PERMIT_REVOKED };
      },
      vaultSecrets: () => ({ "vault://probe/key": "secret-value-123456" }),
      leakFormsCache: new Map(),
      limits: () => DEFAULT_SYSTEM_LIMITS,
      env: () => "dev",
    };
    const result = await executeIoOutboxItem({
      host,
      record,
      binding: { base_url: `http://127.0.0.1:${upstream.port}`, egress_hosts: ["127.0.0.1"], allow_http: true },
      spec,
      simMode: "sandbox",
      nowMs: 1_000_000,
    });
    expect(authorizations).toBe(2);
    expect(hits).toBe(1);
    expect(result.status).toBe("failed");
    expect(result.error_code).toBe(DiagCode.E_PERMIT_REVOKED);
    expect(settled).toHaveLength(1);
  });

  test("P1-8 settle throws after recording, tick does not resurrect with retry settle", async () => {
    const settled: IoExecutionResult[] = [];
    const host: IoHost = {
      settle: (_id, result) => {
        settled.push(result);
        throw new Error("settle transport down after commit");
      },
      authorizeOutbox: async () => ({ authorized: true }),
      vaultSecrets: () => ({}),
      leakFormsCache: new Map(),
      limits: () => DEFAULT_SYSTEM_LIMITS,
      env: () => "sim",
    };
    await runIoOutboxTick({
      host,
      claim: async () => [record],
      resources: { probe: spec },
      endpoints: {},
      simMode: "mock",
      maxWorkers: 1,
      nowMs: 1_000_000,
    });
    expect(settled).toHaveLength(1);
    expect(settled[0]?.status).toBe("done");
  });

  test("P2 sim revoked settles failed and missing authorizer refuses settle", async () => {
    const settled: IoExecutionResult[] = [];
    const revokedHost: IoHost = {
      settle: (_id, result) => {
        settled.push(result);
      },
      authorizeOutbox: async () => ({ authorized: false, error_code: DiagCode.E_PERMIT_REVOKED }),
      vaultSecrets: () => ({}),
      leakFormsCache: new Map(),
      limits: () => DEFAULT_SYSTEM_LIMITS,
      env: () => "sim",
    };
    const result = await executeIoOutboxItem({
      host: revokedHost,
      record,
      binding: { base_url: "https://mock.invalid", egress_hosts: [] },
      spec,
      simMode: "mock",
      nowMs: 1_000_000,
    });
    expect(result.status).toBe("failed");
    expect(settled).toHaveLength(1);
    const { authorizeOutbox: _dropped, ...missingHost } = revokedHost;
    await expect(
      executeIoOutboxItem({
        host: missingHost,
        record,
        binding: { base_url: "https://mock.invalid", egress_hosts: [] },
        spec,
        simMode: "mock",
        nowMs: 1_000_000,
      }),
    ).rejects.toThrow("authorizeOutbox");
    expect(settled).toHaveLength(1);
  });

  test("P2 429 and 5xx retry caps at max attempts", () => {
    expect(classifyIoResponse(429, "idempotent", 0, "3", undefined, 3, 3).status).toBe("failed");
    expect(classifyIoResponse(503, "idempotent", 0, null, undefined, 3, 3).status).toBe("failed");
    expect(classifyIoResponse(503, "idempotent", 0, null, undefined, 2, 3).status).toBe("retry");
    expect(classifyIoResponse(503, "at_most_once", 0, null, undefined, 3, 3).status).toBe("ambiguous");
  });

  test("P2 secrets shorter than 8 chars are scanned and redacted", () => {
    expect(findVaultLeak("echo abc here", formsOf("abc"))?.kind).toBe("raw");
    expect(redactVaultFormsCore("echo abc here", formsOf("abc")).text).toBe("echo [REDACTED] here");
  });

  test("short secrets flag admission scan only exact or in secret context", () => {
    expect(findVaultLeak('{"id":"hello-123"}', formsOf("abc123"), { shortSecrets: "contextual" })).toBe(null);
    expect(findVaultLeak('{"id":"abc123"}', formsOf("abc123"), { shortSecrets: "contextual" })).toBe(null);
    expect(findVaultLeak('{"id":"xabc123y"}', formsOf("abc123"), { shortSecrets: "contextual" })).toBe(null);
    expect(findVaultLeak("abc123", formsOf("abc123"), { shortSecrets: "contextual" })).toEqual({ kind: "raw", confidence: "low" });
    expect(findVaultLeak('{"token":"abc123"}', formsOf("abc123"), { shortSecrets: "contextual" })).toEqual({
      kind: "raw",
      confidence: "low",
    });
    expect(findVaultLeak("api_key=abc123", formsOf("abc123"), { shortSecrets: "contextual" })).toEqual({
      kind: "raw",
      confidence: "low",
    });
    expect(findVaultLeak("Authorization: Bearer abc123", formsOf("abc123"), { shortSecrets: "contextual" })).toEqual({
      kind: "raw",
      confidence: "low",
    });
    expect(findVaultLeak('{"token":"abc1234"}', formsOf("abc123"), { shortSecrets: "contextual" })).toBe(null);
    expect(
      findVaultLeak('{"id":"dummy-secret-value-1234567890"}', formsOf("dummy-secret-value-1234567890"), {
        shortSecrets: "contextual",
      }),
    ).toEqual({
      kind: "raw",
      confidence: "high",
    });
  });

  test("P1-12 unsigned webhook-id rotation cannot bypass dedup and hmac replay window rejects stale", async () => {
    const body = JSON.stringify({ data: { x: 1 } });
    const first = deriveWebhookDedupKeyCore("probe", { "webhook-id": "evt-a" }, body, sha256Hex, "hmac_sha256");
    const rotated = deriveWebhookDedupKeyCore("probe", { "webhook-id": "evt-b" }, body, sha256Hex, "hmac_sha256");
    expect(rotated).toBe(first);
    const secret = "webhook-secret-123456";
    const resource: ResourceSpec = {
      ...spec,
      webhook: {
        signature_header: "x-signature",
        scheme: "hmac_sha256",
        vault_ref: "vault://probe/key",
        tolerance_seconds: 300,
        target: "orders.create",
        scope_key: "tenant",
      },
    };
    const admitted: string[] = [];
    const host = {
      resolveWebhookPermit: async () => "permit1",
      admit: async (input: { dedup_key?: string | undefined }) => {
        admitted.push(input.dedup_key ?? "");
        return { signal_id: "sig1", corr_id: "corr1", state_modified: true, deduplicated: false };
      },
      vaultSecrets: () => ({ "vault://probe/key": secret }),
      maxWebhookBytes: () => 4096,
    };
    const stale = await handleWebhookIngress({
      host,
      resource,
      input: {
        headers: {
          "content-type": "application/json",
          "webhook-id": "evt-a",
          "x-signature-timestamp": "1000",
          "x-signature": hmacSha256Hex(secret, `1000.${body}`),
        },
        raw_body: body,
        now_ms: 2_000_000,
      },
      secrets: [secret],
      target_schema: idSchema,
      require_clean: false,
    });
    expect(stale.http_status).toBe(401);
    expect(admitted).toEqual([]);
  });

  test("P2 resolveAllVaultLeakForms does not bypass env and vault file collision", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-vault-collision-"));
    roots.push(dir);
    const cache = createVaultCacheCore();
    writeVaultSecret(dir, "vault://tok", "file-secret-value", { backend: "plaintext" }, cache);
    const envKey = "CAPCLI_SECRET_V2_746F6B";
    const prior = process.env[envKey];
    process.env[envKey] = "env-secret-value";
    try {
      expect(() => resolveAllVaultLeakForms(dir, [], { backend: "plaintext" }, cache)).toThrow("collides");
    } finally {
      if (prior === undefined) delete process.env[envKey];
      else process.env[envKey] = prior;
    }
  });
});
