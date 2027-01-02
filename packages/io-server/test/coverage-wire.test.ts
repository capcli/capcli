import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type IoExecutionResult,
  type IoOutboxQuotaRecord,
  type IoOutboxRowLike,
  type ResourceSpec,
  type SchemaNode,
  createCapcliError,
  decodeIpcFrames,
  encodeIpcFrame,
} from "@capcli/protocol";
import { createIpcSocketTransport, encodeBase64, hmacSha256Hex, randomBytes } from "@capcli/runtime";
import { createIpcFrameCodec } from "@capcli/wire";
import type { IoHost, WebhookHost } from "../src/driver.types.js";
import { executeIoOutboxItem, reconcileAmbiguousIo, runIoOutboxTick, validateResourceSimMocks } from "../src/io.wire.js";
import { decodeVaultKey, ensureVaultKeyFile, listVaultFileRefs, readVaultKeyFile } from "../src/vault.wire.js";
import { deriveWebhookDedupKey } from "../src/webhook.wire.js";
import { handleWebhookIngress, startWebhookServer } from "../src/webhook.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-iocov-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const str: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const idSchema: SchemaNode = { kind: "object", properties: { id: str }, required: ["id"], additional_properties: false, meta: {} };
const secret = "dummy-secret-value-1234567890";

const makeResource = (overrides?: Partial<ResourceSpec>): ResourceSpec => ({
  id: "probe",
  http: {
    base_url_ref: "endpoint://probe_api",
    auth: { type: "bearer", vault_ref: "vault://probe/key" },
    rate_limit: { calls_per_min: 600, calls_per_month: 10_000 },
  },
  operations: {
    echo: { method: "POST", path: "/echo", req: idSchema, res: idSchema, delivery: "idempotent", sim_mock: { id: "mocked" } },
  },
  vault_refs: ["vault://probe/key"],
  ...overrides,
});

interface RecordOverrides {
  readonly row?: Partial<IoOutboxRowLike>;
  readonly permit_id?: string;
  readonly min_count?: number;
  readonly month_count?: number;
}
const makeRecord = (overrides?: RecordOverrides): IoOutboxQuotaRecord => ({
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
    ...overrides?.row,
  },
  permit_id: overrides?.permit_id ?? "",
  min_count: overrides?.min_count ?? 0,
  month_count: overrides?.month_count ?? 0,
});

interface Settled {
  readonly id: string;
  readonly result: IoExecutionResult;
}
const makeHost = (settled: Settled[], extra?: Partial<IoHost>): IoHost => ({
  settle: (id, result) => {
    settled.push({ id, result });
  },
  authorizeOutbox: async () => ({ authorized: true }),
  vaultSecrets: () => ({ "vault://probe/key": secret }),
  leakFormsCache: new Map(),
  limits: () => DEFAULT_SYSTEM_LIMITS,
  env: () => "dev",
  ...extra,
});

const startUpstream = (handler: (req: Request) => Response | Promise<Response>) =>
  Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });

describe("io exec real call paths", () => {
  test("success, schema mismatch, bad json, retry, ambiguous, failed, leak, quota", async () => {
    let mode = "ok";
    const upstream = startUpstream(async (req) => {
      const body = await req.text();
      if (mode === "ok") return Response.json({ id: JSON.parse(body).id });
      if (mode === "schema") return Response.json({ id: 5 });
      if (mode === "badjson") return new Response("not json", { status: 200 });
      if (mode === "empty") return new Response("", { status: 200 });
      if (mode === "retry") return new Response("busy", { status: 503, headers: { "retry-after": "2" } });
      if (mode === "ratelimit") return new Response("slow", { status: 429, headers: { "retry-after": "3" } });
      if (mode === "failed") return new Response("nope", { status: 404 });
      if (mode === "leak") return Response.json({ id: secret });
      return Response.json({ id: "x" });
    });
    const binding = { base_url: `http://127.0.0.1:${upstream.port}`, egress_hosts: ["127.0.0.1"], allow_http: true };
    const run = async (recordOverrides?: RecordOverrides, resource = makeResource(), hostExtra?: Partial<IoHost>) => {
      const settled: Settled[] = [];
      const result = await executeIoOutboxItem({
        host: makeHost(settled, hostExtra),
        record: makeRecord(recordOverrides),
        binding,
        spec: resource,
        simMode: "sandbox",
        nowMs: 1_000_000,
      });
      return { result, settled };
    };
    try {
      expect((await run()).result.status).toBe("done");
      mode = "schema";
      expect((await run()).result.error_code).toBe(DiagCode.E_CONTRACT_VIOLATION);
      mode = "badjson";
      expect((await run()).result.error_code).toBe(DiagCode.E_CONTRACT_VIOLATION);
      mode = "empty";
      expect((await run()).result.error_code).toBe(DiagCode.E_CONTRACT_VIOLATION);
      mode = "retry";
      const retry = await run();
      expect(retry.result.status).toBe("retry");
      expect(retry.result.next_deliver_at).toBe(1_002_000);
      mode = "ratelimit";
      expect((await run()).result.error_code).toBe(DiagCode.E_IO_RATE_LIMIT);
      mode = "failed";
      expect((await run()).result.status).toBe("failed");
      mode = "leak";
      let revoked = "";
      const leaked = await run({ permit_id: "permit1" }, makeResource(), {
        revokePermit: (permitId) => {
          revoked = permitId;
        },
      });
      expect(leaked.result.error_code).toBe(DiagCode.E_SECRET_LEAK);
      expect(revoked).toBe("permit1");
      mode = "ok";
      const quota = await run({ min_count: 600 });
      expect(quota.result.status).toBe("retry");
      expect(quota.result.error_code).toBe(DiagCode.E_IO_RATE_LIMIT);
      const atMostOnce = makeResource({
        operations: { echo: { method: "POST", path: "/echo", req: idSchema, res: idSchema, delivery: "at_most_once" } },
      });
      let flushed = false;
      mode = "retry";
      const ambiguous = await run(undefined, atMostOnce, {
        flushAtMostOnce: async () => {
          flushed = true;
        },
      });
      expect(ambiguous.result.status).toBe("ambiguous");
      expect(flushed).toBe(true);
      const getResource = makeResource({
        operations: { echo: { method: "GET", path: "/echo", req: idSchema, res: idSchema, delivery: "idempotent" } },
      });
      mode = "schema";
      expect((await run(undefined, getResource)).result.status).toBe("failed");
    } finally {
      await upstream.stop(true);
    }
  });
  test("transport fault, terminal ssrf, unknown op, prod-only, missing secret", async () => {
    const dead = startUpstream(() => Response.json({ id: "x" }));
    const deadPort = dead.port;
    await dead.stop(true);
    const binding = { base_url: `http://127.0.0.1:${deadPort}`, egress_hosts: ["127.0.0.1"], allow_http: true };
    const settled: Settled[] = [];
    const fault = await executeIoOutboxItem({
      host: makeHost(settled),
      record: makeRecord(),
      binding,
      spec: makeResource(),
      simMode: "sandbox",
      nowMs: 1_000_000,
    });
    expect(fault.status).toBe("retry");
    const exhausted = await executeIoOutboxItem({
      host: makeHost(settled),
      record: makeRecord({ row: { attempts: 3 } }),
      binding,
      spec: makeResource(),
      simMode: "sandbox",
      nowMs: 1_000_000,
    });
    expect(exhausted.status).toBe("failed");
    const ssrf = await executeIoOutboxItem({
      host: makeHost(settled),
      record: makeRecord(),
      binding: { base_url: "http://127.0.0.1:9", egress_hosts: ["other.example.com"], allow_http: true },
      spec: makeResource(),
      simMode: "sandbox",
      nowMs: 1_000_000,
    });
    expect(ssrf.status).toBe("failed");
    await expect(
      executeIoOutboxItem({
        host: makeHost(settled),
        record: makeRecord({ row: { op: "missing" } }),
        binding,
        spec: makeResource(),
        simMode: "sandbox",
        nowMs: 1_000_000,
      }),
    ).rejects.toThrow("unknown io op");
    await expect(
      executeIoOutboxItem({
        host: makeHost(settled),
        record: makeRecord(),
        binding,
        spec: makeResource(),
        simMode: "prod-only",
        nowMs: 1_000_000,
      }),
    ).rejects.toThrow("prod-only");
    const noSecret = await executeIoOutboxItem({
      host: makeHost(settled, { vaultSecrets: () => ({}) }),
      record: makeRecord(),
      binding,
      spec: makeResource(),
      simMode: "sandbox",
      nowMs: 1_000_000,
    });
    expect(noSecret.status).toBe("failed");
    expect(noSecret.error_code).toBe(DiagCode.E_MISSING_SECRET);
  });
});

describe("pre-egress permit authorization", () => {
  test("revoked, missing, and throwing authorizers fire zero egress", async () => {
    let hits = 0;
    const upstream = startUpstream(async (req) => {
      hits += 1;
      const body: unknown = JSON.parse(await req.text());
      return Response.json({ id: typeof body === "object" && body !== null ? Reflect.get(body, "id") : "x" });
    });
    const binding = { base_url: `http://127.0.0.1:${upstream.port}`, egress_hosts: ["127.0.0.1"], allow_http: true };
    try {
      const authorizedIds: string[] = [];
      const settledOk: Settled[] = [];
      const ok = await executeIoOutboxItem({
        host: makeHost(settledOk, {
          authorizeOutbox: async (outboxId) => {
            authorizedIds.push(outboxId);
            return { authorized: true };
          },
        }),
        record: makeRecord(),
        binding,
        spec: makeResource(),
        simMode: "sandbox",
        nowMs: 1_000_000,
      });
      expect(ok.status).toBe("done");
      expect(authorizedIds).toEqual(["out1"]);
      expect(hits).toBe(1);
      const settledRevoked: Settled[] = [];
      const revoked = await executeIoOutboxItem({
        host: makeHost(settledRevoked, { authorizeOutbox: async () => ({ authorized: false, error_code: "E_PERMIT_REVOKED" }) }),
        record: makeRecord(),
        binding,
        spec: makeResource(),
        simMode: "sandbox",
        nowMs: 1_000_000,
      });
      expect(revoked.status).toBe("failed");
      expect(revoked.error_code).toBe(DiagCode.E_PERMIT_REVOKED);
      expect(settledRevoked).toEqual([{ id: "out1", result: revoked }]);
      expect(hits).toBe(1);
      const settledMissing: Settled[] = [];
      await expect(
        executeIoOutboxItem({
          host: makeHost(settledMissing, { authorizeOutbox: undefined }),
          record: makeRecord(),
          binding,
          spec: makeResource(),
          simMode: "sandbox",
          nowMs: 1_000_000,
        }),
      ).rejects.toThrow("authorizeOutbox");
      expect(settledMissing).toEqual([]);
      expect(hits).toBe(1);
      const settledThrowing: Settled[] = [];
      await expect(
        executeIoOutboxItem({
          host: makeHost(settledThrowing, {
            authorizeOutbox: async () => {
              throw new Error("authorize transport down");
            },
          }),
          record: makeRecord(),
          binding,
          spec: makeResource(),
          simMode: "sandbox",
          nowMs: 1_000_000,
        }),
      ).rejects.toThrow("authorize transport down");
      expect(settledThrowing).toEqual([]);
      expect(hits).toBe(1);
      const settledPaused: Settled[] = [];
      await expect(
        executeIoOutboxItem({
          host: makeHost(settledPaused, { authorizeOutbox: async () => ({ authorized: false, error_code: "E_THRASH_COOLDOWN" }) }),
          record: makeRecord(),
          binding,
          spec: makeResource(),
          simMode: "sandbox",
          nowMs: 1_000_000,
        }),
      ).rejects.toThrow("withheld egress");
      expect(settledPaused).toEqual([]);
      expect(hits).toBe(1);
    } finally {
      await upstream.stop(true);
    }
  });
});

describe("io tick, sim mocks, reconcile", () => {
  test("tick parallel and sequential with retry marking", async () => {
    const settled: Settled[] = [];
    const tick = await runIoOutboxTick({
      host: makeHost(settled),
      claim: async (limit) => {
        expect(limit).toBe(4);
        return [makeRecord(), makeRecord({ row: { id: "out2", resource_id: "unknown" } })];
      },
      resources: { probe: makeResource() },
      endpoints: {},
      simMode: "mock",
      maxWorkers: 4,
      nowMs: 1_000_000,
    });
    expect(tick.processed).toBe(2);
    expect(settled.map((s) => s.result.status).sort()).toEqual(["done", "retry"]);
    const settledSeq: Settled[] = [];
    const tickSeq = await runIoOutboxTick({
      host: makeHost(settledSeq),
      claim: async () => [makeRecord()],
      resources: { probe: makeResource() },
      endpoints: {},
      simMode: "dry-run",
      maxWorkers: 0,
      nowMs: 1_000_000,
      sequential: true,
    });
    expect(tickSeq.processed).toBe(1);
    expect(settledSeq[0]?.result.status).toBe("done");
  });
  test("tick settle failure is not retried into a second settle", async () => {
    let settleCalls = 0;
    const tick = await runIoOutboxTick({
      host: makeHost([], {
        settle: () => {
          settleCalls += 1;
          throw new Error("settle down");
        },
      }),
      claim: async () => [makeRecord()],
      resources: { probe: makeResource() },
      endpoints: {},
      simMode: "mock",
      maxWorkers: 1,
      nowMs: 1_000_000,
    });
    expect(tick.processed).toBe(1);
    expect(settleCalls).toBe(1);
  });
  test("validateResourceSimMocks and reconcile paths", async () => {
    validateResourceSimMocks(makeResource());
    validateResourceSimMocks(
      makeResource({ operations: { echo: { method: "POST", path: "/echo", req: idSchema, res: idSchema, delivery: "idempotent" } } }),
    );
    expect(() =>
      validateResourceSimMocks(
        makeResource({
          operations: {
            echo: { method: "POST", path: "/echo", req: idSchema, res: idSchema, delivery: "idempotent", sim_mock: { id: 5 } },
          },
        }),
      ),
    ).toThrow("sim_mock");
    const settled: Settled[] = [];
    const host = makeHost(settled);
    expect(
      await reconcileAmbiguousIo(host, { io_id: "io1", resolution: "ok", payload: { id: "x" } }, 1000, {
        attempts: 1,
        leased_until: 999999,
      }),
    ).toBe(true);
    expect(settled[0]?.result.status).toBe("done");
    expect(await reconcileAmbiguousIo(host, { io_id: "io2", resolution: "fail" }, 1000, { attempts: 1, leased_until: 999999 })).toBe(true);
    expect(settled[1]?.result.status).toBe("failed");
    const custom = {
      ...host,
      reconcileAmbiguous: async () => false,
    };
    expect(
      await reconcileAmbiguousIo(custom, { io_id: "io3", resolution: "ok", payload: null }, 1000, { attempts: 1, leased_until: 999999 }),
    ).toBe(false);
  });
});

describe("webhook ingress and server", () => {
  const webhookResource = makeResource({
    webhook: {
      signature_header: "x-signature",
      scheme: "hmac_sha256",
      vault_ref: "vault://probe/key",
      tolerance_seconds: 300,
      target: "orders.create",
      scope_key: "tenant",
    },
  });
  const makeWebhookHost = (admitError?: Error): WebhookHost => ({
    resolveWebhookPermit: async () => "permit1",
    admit: async () => {
      if (admitError !== undefined) throw admitError;
      return { signal_id: "sig1", corr_id: "corr1", state_modified: true, deduplicated: false };
    },
    vaultSecrets: () => ({ "vault://probe/key": secret }),
    maxWebhookBytes: () => 4096,
  });
  test("ingress status mapping", async () => {
    const body = JSON.stringify({ id: "evt1" });
    const headers = {
      "content-type": "application/json",
      "x-signature-timestamp": "1000",
      "x-signature": hmacSha256Hex(secret, `1000.${body}`),
    };
    const ok = await handleWebhookIngress({
      host: makeWebhookHost(),
      resource: webhookResource,
      input: { headers, raw_body: body, now_ms: 1_000_000 },
      secrets: [secret],
      target_schema: idSchema,
      require_clean: false,
    });
    expect(ok).toEqual({ http_status: 202, signal_id: "sig1", deduplicated: false });
    expect(
      (
        await handleWebhookIngress({
          host: makeWebhookHost(),
          resource: makeResource(),
          input: { headers, raw_body: body, now_ms: 1_000_000 },
          secrets: [secret],
          target_schema: idSchema,
          require_clean: false,
        })
      ).http_status,
    ).toBe(400);
    expect(
      (
        await handleWebhookIngress({
          host: makeWebhookHost(),
          resource: webhookResource,
          input: { headers, raw_body: body, now_ms: 0 },
          secrets: [secret],
          target_schema: idSchema,
          require_clean: false,
          max_webhook_bytes: 4,
        })
      ).http_status,
    ).toBe(413);
    expect(
      (
        await handleWebhookIngress({
          host: makeWebhookHost(),
          resource: webhookResource,
          input: { headers: { "content-type": "text/plain" }, raw_body: body, now_ms: 0 },
          secrets: [secret],
          target_schema: idSchema,
          require_clean: false,
        })
      ).http_status,
    ).toBe(415);
    expect(
      (
        await handleWebhookIngress({
          host: makeWebhookHost(),
          resource: webhookResource,
          input: { headers: { "content-type": "application/json", "x-signature": "00" }, raw_body: body, now_ms: 0 },
          secrets: [secret],
          target_schema: idSchema,
          require_clean: false,
        })
      ).http_status,
    ).toBe(401);
    const queueFull = createCapcliError({ code: DiagCode.E_QUEUE_FULL, remedy: "full", culprit: "engine" });
    expect(
      (
        await handleWebhookIngress({
          host: makeWebhookHost(queueFull),
          resource: webhookResource,
          input: { headers, raw_body: body, now_ms: 1_000_000 },
          secrets: [secret],
          target_schema: idSchema,
          require_clean: false,
        })
      ).http_status,
    ).toBe(429);
    expect(
      (
        await handleWebhookIngress({
          host: makeWebhookHost(new Error("boom")),
          resource: webhookResource,
          input: { headers, raw_body: body, now_ms: 1_000_000 },
          secrets: [secret],
          target_schema: idSchema,
          require_clean: false,
        })
      ).http_status,
    ).toBe(400);
    expect(deriveWebhookDedupKey("probe", {}, body)).toBe("wh:probe:evt:evt1");
  });
  test("webhook http server routes", async () => {
    const server = await startWebhookServer(
      makeWebhookHost(),
      "127.0.0.1:0",
      [{ resource: webhookResource, target_schema: idSchema, require_clean: false }],
      {
        render_metrics: () => "capcli_up 1\n",
      },
    );
    try {
      const base = `http://${server.addr}`;
      const metrics = await fetch(`${base}/metrics`);
      expect(metrics.status).toBe(200);
      expect(await metrics.text()).toContain("capcli_up");
      const body = JSON.stringify({ id: "evt2" });
      const ts = String(Math.floor(Date.now() / 1000));
      const posted = await fetch(`${base}/webhooks/probe`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature-timestamp": ts,
          "x-signature": hmacSha256Hex(secret, `${ts}.${body}`),
        },
        body,
      });
      expect(posted.status).toBe(202);
      await posted.text();
      const unknown = await fetch(`${base}/webhooks/unknown`, { method: "POST", headers: { "content-type": "application/json" }, body });
      expect(unknown.status).toBe(400);
      await unknown.text();
      const badPath = await fetch(`${base}/webhooks/a/b`, { method: "POST", body });
      expect(badPath.status).toBe(400);
      await badPath.text();
      const notFound = await fetch(`${base}/nope`);
      expect(notFound.status).toBe(404);
      await notFound.text();
      const origin = await fetch(`${base}/metrics`, { headers: { origin: "https://evil.example" } });
      expect(origin.status).toBe(403);
      await origin.text();
    } finally {
      await server.stop();
    }
  });
});

describe("socket transport and vault files", () => {
  test("transport request/serve/cursor/quarantine/sleep/token", async () => {
    const dir = makeDir();
    const chanPath = join(dir, "chan.sock");
    const transport = createIpcSocketTransport({
      codec: createIpcFrameCodec(),
      kernelSocketPath: chanPath,
      chanSocketPath: chanPath,
      dataDir: dir,
      token: "tok1",
    });
    expect(transport.token).toBe("tok1");
    expect(await transport.load_cursor()).toBeNull();
    await transport.save_cursor_atomic('{"seq":1}');
    expect(await transport.load_cursor()).toBe('{"seq":1}');
    expect(await transport.count_quarantine()).toBe(0);
    await transport.append_quarantine('{"bad":1}');
    await transport.append_quarantine('{"bad":2}');
    expect(await transport.count_quarantine()).toBe(2);
    await transport.sleep(1);
    const handle = await transport.serve(async (frame) => {
      const value: unknown = decodeIpcFrames(frame).values[0];
      const id: unknown = typeof value === "object" && value !== null ? Reflect.get(value, "id") : undefined;
      if (typeof id !== "string") throw new Error("frame id must be a string");
      return encodeIpcFrame({ id, ok: true, result: { pong: true } });
    });
    try {
      const reply = await transport.request(encodeIpcFrame({ id: "1", method: "health", params: {} }));
      expect(decodeIpcFrames(reply).values[0]).toMatchObject({ id: "1", ok: true });
    } finally {
      await handle.stop();
    }
    const noChan = createIpcSocketTransport({ codec: createIpcFrameCodec(), kernelSocketPath: join(dir, "missing.sock"), dataDir: dir });
    await expect(async () => noChan.serve(async (frame) => frame)).toThrow("chanSocketPath required");
    await expect(noChan.request(encodeIpcFrame({ id: "2", method: "health", params: {} }))).rejects.toThrow();
  });
  test("vault key decode/ensure/list", () => {
    const encoded = encodeBase64(randomBytes(32));
    expect(decodeVaultKey(encoded, "key").byteLength).toBe(32);
    expect(decodeVaultKey(` ${encoded}\n`, "key").byteLength).toBe(32);
    expect(() => decodeVaultKey("not base64!!", "key")).toThrow("base64-encoded 32 bytes");
    expect(() => decodeVaultKey(encodeBase64(randomBytes(16)), "key")).toThrow("base64-encoded 32 bytes");
    const dir = makeDir();
    expect(readVaultKeyFile(dir)).toBeNull();
    const keyPath = ensureVaultKeyFile(dir);
    expect(readVaultKeyFile(dir)?.byteLength).toBe(32);
    expect(ensureVaultKeyFile(dir)).toBe(keyPath);
    mkdirSync(join(dir, "private", "vault", "probe"), { recursive: true });
    writeFileSync(join(dir, "private", "vault", "probe", "key"), "secret");
    writeFileSync(join(dir, "private", "vault", "top"), "secret2");
    expect(listVaultFileRefs(dir)).toEqual(["probe/key", "top"]);
    expect(listVaultFileRefs(makeDir())).toEqual([]);
  });
});
