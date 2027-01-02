import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SYSTEM_LIMITS, type ResourceSpec, type SchemaNode, decodeIpcFrames, encodeIpcFrame } from "@capcli/protocol";
import { connectSocket, createIpcSocketTransport, hmacSha256Hex } from "@capcli/runtime";
import { type WireClient, createIpcFrameCodec } from "@capcli/wire";
import { createIoVaultContext, createIsolatedWebhookHost, handleVaultMethod, startIoServer, vaultScanText } from "../src/server.wire.js";
import { createVaultCacheCore } from "../src/vault.core.js";
import { writeVaultSecret } from "../src/vault.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-iosrv-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const str: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const idSchema: SchemaNode = { kind: "object", properties: { id: str }, required: ["id"], additional_properties: false, meta: {} };
const secret = "dummy-secret-value-1234567890";

const resource: ResourceSpec = {
  id: "probe",
  http: {
    base_url_ref: "endpoint://probe_api",
    auth: { type: "bearer", vault_ref: "vault://probe/key" },
    rate_limit: { calls_per_min: 600, calls_per_month: 10000 },
  },
  operations: {
    echo: { method: "POST", path: "/echo", req: idSchema, res: idSchema, delivery: "idempotent", sim_mock: { id: "mocked" } },
  },
  webhook: {
    signature_header: "x-signature",
    scheme: "hmac_sha256",
    vault_ref: "vault://probe/key",
    tolerance_seconds: 300,
    target: "orders.create",
    scope_key: "tenant",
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
  permit_id: "",
  min_count: 0,
  month_count: 0,
};

describe("io vault context and methods", () => {
  test("scan, secret_set, reload, unknown method, bad ref", async () => {
    const dir = makeDir();
    writeVaultSecret(dir, "vault://probe/key", secret, { backend: "plaintext" }, createVaultCacheCore());
    const ctx = createIoVaultContext({ state_dir: dir, backend: () => "plaintext", vaultRefs: () => ["vault://probe/key"] });
    expect(vaultScanText(ctx, "clean text")).toEqual({ leaked: false });
    const leaked = vaultScanText(ctx, `echo ${secret} done`);
    expect(leaked.leaked).toBe(true);
    expect(leaked.redacted).toBe("echo [REDACTED] done");
    expect(await handleVaultMethod(ctx, "vault.scan", { text: `x ${secret}` })).toMatchObject({ leaked: true });
    await expect(handleVaultMethod(ctx, "vault.scan", {})).rejects.toThrow("vault.scan params text");
    expect(
      await handleVaultMethod(ctx, "vault.secret_set", { vault_ref: "vault://probe/other", secret: "second-secret-value-1" }),
    ).toMatchObject({
      set: true,
    });
    await expect(handleVaultMethod(ctx, "vault.secret_set", { vault_ref: "not-a-ref", secret: "x" })).rejects.toThrow("vault://");
    await expect(handleVaultMethod(ctx, "vault.reload", { vault_refs: ["vault://probe/key", "junk"] })).rejects.toThrow(
      "must be a vault:// ref",
    );
    await expect(handleVaultMethod(ctx, "vault.reload", { vault_refs: ["vault://probe/key", 5] })).rejects.toThrow("vault.reload params");
    await expect(handleVaultMethod(ctx, "vault.reload", {})).rejects.toThrow("vault.reload params vault_refs");
    expect(await handleVaultMethod(ctx, "vault.reload", { vault_refs: ["vault://probe/key"] })).toMatchObject({
      reloaded_count: 1,
    });
    await expect(handleVaultMethod(ctx, "health", {})).resolves.toMatchObject({ ok: true, high_water_commit_seq: 0 });
  });
});

describe("startIoServer embedded and isolated seams", () => {
  test("tick via claim/host, webhook listener, chan socket, poll loop", async () => {
    const dir = makeDir();
    writeVaultSecret(dir, "vault://probe/key", secret, { backend: "plaintext" }, createVaultCacheCore());
    const settled: string[] = [];
    let claimed = false;
    const chanPath = join(dir, "chan.sock");
    const server = await startIoServer({
      vault: createIoVaultContext({ state_dir: dir, backend: "plaintext", vaultRefs: () => ["vault://probe/key"] }),
      resourcesOf: () => ({ probe: resource }),
      endpointsOf: () => ({}),
      simModeOf: () => "mock",
      limitsOf: () => DEFAULT_SYSTEM_LIMITS,
      envOf: () => "sim",
      maxWorkersOf: () => 2,
      pollMs: 0,
      chan: createIpcSocketTransport({
        codec: createIpcFrameCodec(),
        kernelSocketPath: chanPath,
        chanSocketPath: chanPath,
        dataDir: dir,
        token: "chan-token",
      }),
      claim: async () => {
        if (claimed) return [];
        claimed = true;
        return [record];
      },
      host: {
        settle: (id) => {
          settled.push(id);
        },
      },
      webhook: {
        addr: "127.0.0.1:0",
        entries: () => [{ resource, target_schema: idSchema, require_clean: false }],
        host: {
          resolveWebhookPermit: async () => "permit1",
          admit: async () => ({ signal_id: "sig_wh", corr_id: "corr1", state_modified: true, deduplicated: false }),
          vaultSecrets: () => ({ "vault://probe/key": secret }),
          maxWebhookBytes: () => 4096,
        },
        options: { render_metrics: () => "capcli_up 1\n" },
      },
    });
    try {
      const tick = await server.tick();
      expect(tick.processed).toBe(1);
      expect(settled).toEqual(["out1"]);
      expect(server.vaultScan(`x ${secret}`).leaked).toBe(true);
      expect(await server.handleVault("vault.scan", { text: "clean" })).toEqual({ leaked: false });
      expect(server.host.limits()).toBe(DEFAULT_SYSTEM_LIMITS);
      expect(server.host.env()).toBe("sim");
      expect(server.host.vaultSecrets(["vault://probe/key"])).toEqual({ "vault://probe/key": secret });
      const reply = await new Promise<unknown>((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => rejectPromise(new Error("chan timeout")), 5000);
        void connectSocket({
          unix: chanPath,
          socket: {
            data: (socket, chunk) => {
              clearTimeout(timer);
              socket.terminate();
              resolvePromise(decodeIpcFrames(chunk).values[0]);
            },
            error: (_socket, err) => rejectPromise(err),
          },
        }).then((socket) => socket.write(encodeIpcFrame({ id: "1", method: "health", params: {}, token: "chan-token" })));
      });
      expect(reply).toMatchObject({ id: "1", ok: true });
    } finally {
      await server.stop();
    }
  });
  test("client-backed claim/settle/authorize, missing client errors, isolated webhook host", async () => {
    const dir = makeDir();
    const leases = [
      {
        io_id: "out9",
        signal_id: "sig9",
        resource_id: "probe",
        op: "echo",
        scope_key: "tenant",
        request: { id: "hello" },
        reply_to: "",
        idempotency_key: "idem9",
        attempts: 1,
        leased_until: Number.MAX_SAFE_INTEGER,
      },
    ];
    const completed: unknown[] = [];
    const authorizeReqs: unknown[] = [];
    const unused = async (): Promise<never> => {
      throw new Error("unused wire client method");
    };
    const client: WireClient = {
      log_snapshot: unused,
      log_tail: unused,
      outbox_claim: async () => ({ leases }),
      outbox_complete: async (req) => {
        completed.push(req);
        return { settled: true };
      },
      outbox_authorize: async (req) => {
        authorizeReqs.push(req);
        return req.io_id === "out9" ? { authorized: true } : { authorized: false, error_code: "E_PERMIT_REVOKED" };
      },
      server_register: unused,
      query_route: unused,
      health: unused,
      repair: unused,
      vault_scan: unused,
      vault_secret_set: unused,
      vault_reload: unused,
      vault_check: unused,
      webhook_admit: async (req) => ({
        signal_id: req.signal_id,
        corr_id: "corr1",
        state_modified: true,
        deduplicated: false,
      }),
      load_cursor: async () => null,
      save_cursor_atomic: async () => undefined,
      append_quarantine: async () => undefined,
      count_quarantine: async () => 0,
      sleep: async () => undefined,
    };
    const server = await startIoServer({
      vault: createIoVaultContext({ state_dir: dir, backend: "plaintext" }),
      resourcesOf: () => ({ probe: resource }),
      endpointsOf: () => ({}),
      simModeOf: () => "mock",
      pollMs: 0,
      client,
    });
    try {
      expect((await server.tick()).processed).toBe(1);
      expect(completed.length).toBe(1);
      expect(await server.host.authorizeOutbox?.("out9")).toEqual({ authorized: true });
      expect(await server.host.authorizeOutbox?.("revoked1")).toEqual({ authorized: false, error_code: "E_PERMIT_REVOKED" });
      expect(authorizeReqs).toEqual([{ io_id: "out9" }, { io_id: "out9" }, { io_id: "revoked1" }]);
    } finally {
      await server.stop();
    }
    const bare = await startIoServer({
      vault: createIoVaultContext({ state_dir: dir, backend: "plaintext" }),
      resourcesOf: () => ({}),
      endpointsOf: () => ({}),
      simModeOf: () => "mock",
      pollMs: 0,
    });
    try {
      await expect(bare.tick()).rejects.toThrow("claim requires");
      await expect(bare.host.settle("out1", { status: "done" }, 1000, { attempts: 1, leased_until: 999999 })).rejects.toThrow(
        "settle requires",
      );
    } finally {
      await bare.stop();
    }
    const webhookHost = createIsolatedWebhookHost({
      client,
      vaultSecrets: () => ({ "vault://probe/key": secret }),
      maxWebhookBytes: () => 4096,
    });
    expect(await webhookHost.resolveWebhookPermit("probe", 1000)).toBe("probe");
    const admitted = await webhookHost.admit(
      {
        target: "orders.create",
        payload: { id: "x" },
        schema: idSchema,
        permit_id: "probe",
        signal_id: "sig_wh",
        dedup_key: "wh:probe:evt:1",
        dedup_global: true,
        taint: "untrusted",
        require_clean: false,
        scope_key: "tenant",
      },
      1000,
    );
    expect(admitted.signal_id).toBe("sig_wh");
    expect(webhookHost.maxWebhookBytes()).toBe(4096);
    expect(webhookHost.vaultSecrets(["vault://probe/key"])).toEqual({ "vault://probe/key": secret });
    expect(hmacSha256Hex(secret, "{}")).toHaveLength(64);
  });
});
