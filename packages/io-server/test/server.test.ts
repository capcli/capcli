import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type ResourceSpec,
  type SchemaNode,
  decodeIpcFrames,
  decodeIpcResponse,
  encodeIpcFrame,
  stripUndefined,
} from "@capcli/protocol";
import { createIpcSocketTransport } from "@capcli/runtime";
import { createIpcFrameCodec } from "@capcli/wire";
import { createIoVaultContext, handleVaultMethod, startIoServer, vaultScanText } from "../src/server.wire.js";
import { createVaultCacheCore } from "../src/vault.core.js";
import { writeVaultSecret } from "../src/vault.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-io-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const str: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const idSchema: SchemaNode = { kind: "object", properties: { id: str }, required: ["id"], additional_properties: false, meta: {} };

describe("vault scan/secret_set/reload handlers", () => {
  test("scan reports leaked + redacted only; secret_set and reload round-trip", async () => {
    const dir = makeDir();
    const secret = "dummy-secret-value-1234567890";
    writeVaultSecret(dir, "vault://probe/key", secret, { backend: "plaintext" }, createVaultCacheCore());
    const ctx = createIoVaultContext({ stateDir: dir, backend: "plaintext", vaultRefs: () => ["vault://probe/key"] });
    expect(vaultScanText(ctx, "hello world")).toEqual({ leaked: false });
    const leaked = vaultScanText(ctx, `echo ${secret} done`);
    expect(leaked.leaked).toBe(true);
    expect(leaked.redacted).toBe("echo [REDACTED] done");
    expect(JSON.stringify(leaked).includes(secret)).toBe(false);

    const set = await handleVaultMethod(ctx, "vault.secret_set", { vault_ref: "vault://probe/other", secret: "second-secret-value-1" });
    expect(set).toMatchObject({ vault_ref: "vault://probe/other", set: true });
    const scan = await handleVaultMethod(ctx, "vault.scan", { text: "leak second-secret-value-1 here" });
    expect(scan).toMatchObject({ leaked: true });
    const reload = await handleVaultMethod(ctx, "vault.reload", { vault_refs: ["vault://probe/key"] });
    expect(reload).toMatchObject({ reloaded_count: 1 });
    const checked = await handleVaultMethod(ctx, "vault.check", { vault_refs: ["vault://probe/key", "vault://probe/other"] });
    expect(checked).toEqual({ ok: true, checked_count: 2 });
    expect(JSON.stringify(checked).includes(secret)).toBe(false);
    await expect(handleVaultMethod(ctx, "vault.check", { vault_refs: ["vault://probe/missing"] })).rejects.toMatchObject({
      diagnostic: { code: DiagCode.E_MISSING_SECRET },
    });
    await expect(handleVaultMethod(ctx, "vault.check", { vault_refs: ["junk"] })).rejects.toThrow("vault://");
    await expect(handleVaultMethod(ctx, "vault.check", {})).rejects.toThrow("vault.check params vault_refs is required");
    const health = await handleVaultMethod(ctx, "health", { server_id: "io" });
    expect(health).toEqual({
      id: "io",
      status: "up",
      ok: true,
      high_water_commit_seq: 0,
      lag_commit_seq: 0,
      quarantined_count: 0,
      degraded: false,
      rebuilding: false,
    });
    expect(decodeIpcResponse("health", stripUndefined({ ...health }))).toEqual(health);
    await expect(handleVaultMethod(ctx, "health", { bogus: 1 })).rejects.toThrow("health params");
  });
});

describe("startIoServer embedded tick", () => {
  test("claim -> sim execute -> settle via injected host; vaultScan wired", async () => {
    const dir = makeDir();
    const secret = "dummy-secret-value-1234567890";
    writeVaultSecret(dir, "vault://probe/key", secret, { backend: "plaintext" }, createVaultCacheCore());
    const resource: ResourceSpec = {
      id: "probe",
      http: {
        base_url_ref: "endpoint://probe_api",
        auth: { type: "bearer", vault_ref: "vault://probe/key" },
        rate_limit: { calls_per_min: 600, calls_per_month: 10_000 },
      },
      operations: {
        echo: {
          method: "POST",
          path: "/echo",
          req: idSchema,
          res: idSchema,
          delivery: "idempotent",
          sim_mock: { id: "mocked" },
        },
      },
      vault_refs: ["vault://probe/key"],
    };
    const settled: { id: string; status: string }[] = [];
    let claimed = false;
    const server = await startIoServer({
      vault: createIoVaultContext({ stateDir: dir, backend: "plaintext", vaultRefs: () => ["vault://probe/key"] }),
      resourcesOf: () => ({ probe: resource }),
      endpointsOf: () => ({}),
      simModeOf: () => "mock",
      pollMs: 0,
      claim: async () => {
        if (claimed) return [];
        claimed = true;
        return [
          {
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
          },
        ];
      },
      host: {
        settle: (id, result) => {
          settled.push({ id, status: result.status });
        },
        authorizeOutbox: async () => ({ authorized: true }),
        limits: () => DEFAULT_SYSTEM_LIMITS,
        env: () => "sim",
      },
    });
    try {
      const tick = await server.tick();
      expect(tick.processed).toBe(1);
      expect(settled).toEqual([{ id: "out1", status: "done" }]);
      expect(server.vaultScan(`x ${secret}`).leaked).toBe(true);
      expect(server.vaultScan("clean").leaked).toBe(false);
    } finally {
      await server.stop();
    }
  });
});

describe("socket transport frame buffering", () => {
  test("partial and coalesced frames on chan socket are reassembled", async () => {
    const dir = makeDir();
    const chanPath = join(dir, "chan.sock");
    const transport = createIpcSocketTransport({
      codec: createIpcFrameCodec(),
      kernelSocketPath: chanPath,
      chanSocketPath: chanPath,
      dataDir: dir,
    });
    const seen: string[] = [];
    const handle = await transport.serve(async (frame) => {
      const value = decodeIpcFrames(frame).values[0];
      const id = typeof value === "object" && value !== null && "id" in value ? String(value["id"]) : "?";
      seen.push(id);
      return encodeIpcFrame({ id, ok: true, result: { pong: id } });
    });
    try {
      const frame1 = encodeIpcFrame({ id: "1", method: "health", params: {} });
      const frame2 = encodeIpcFrame({ id: "2", method: "health", params: {} });
      const replies = await new Promise<string[]>((resolvePromise, rejectPromise) => {
        const socket = createConnection(chanPath);
        let buffer: Uint8Array = new Uint8Array(0);
        const timer = setTimeout(() => rejectPromise(new Error("timed out waiting for replies")), 5_000);
        socket.on("connect", () => {
          socket.write(frame1.subarray(0, 3));
          setTimeout(() => {
            const tail = new Uint8Array(frame1.byteLength - 3 + frame2.byteLength);
            tail.set(frame1.subarray(3));
            tail.set(frame2, frame1.byteLength - 3);
            socket.write(tail);
          }, 20);
        });
        socket.on("data", (chunk: Buffer) => {
          const merged = new Uint8Array(buffer.byteLength + chunk.byteLength);
          merged.set(buffer);
          merged.set(chunk, buffer.byteLength);
          buffer = merged;
          const decoded = decodeIpcFrames(buffer);
          if (decoded.values.length >= 2) {
            clearTimeout(timer);
            socket.end();
            resolvePromise(decoded.values.map((v) => JSON.stringify(v)));
          }
        });
        socket.on("error", rejectPromise);
      });
      expect(seen).toEqual(["1", "2"]);
      expect(replies[0]).toContain('"pong":"1"');
      expect(replies[1]).toContain('"pong":"2"');
      expect(DiagCode.E_SECRET_LEAK).toBe("E_SECRET_LEAK");
    } finally {
      await handle.stop();
    }
  });
});

describe("startIoServer chan socket", () => {
  test("health and vault.scan served with token; wrong token denied typed", async () => {
    const dir = makeDir();
    const secret = "dummy-secret-value-1234567890";
    writeVaultSecret(dir, "vault://probe/key", secret, { backend: "plaintext" }, createVaultCacheCore());
    const chanPath = join(dir, "chan.sock");
    const server = await startIoServer({
      vault: createIoVaultContext({ stateDir: dir, backend: "plaintext", vaultRefs: () => ["vault://probe/key"] }),
      resourcesOf: () => ({}),
      endpointsOf: () => ({}),
      simModeOf: () => "mock",
      pollMs: 0,
      chan: createIpcSocketTransport({
        codec: createIpcFrameCodec(),
        kernelSocketPath: chanPath,
        chanSocketPath: chanPath,
        dataDir: dir,
        token: "chan-token-1",
      }),
    });
    const rpc = (frame: ReturnType<typeof encodeIpcFrame>): Promise<unknown> =>
      new Promise((resolvePromise, rejectPromise) => {
        const socket = createConnection(chanPath);
        let buffer: Uint8Array = new Uint8Array(0);
        const timer = setTimeout(() => rejectPromise(new Error("chan rpc timed out")), 5_000);
        socket.on("connect", () => socket.write(frame));
        socket.on("data", (chunk: Buffer) => {
          const merged = new Uint8Array(buffer.byteLength + chunk.byteLength);
          merged.set(buffer);
          merged.set(chunk, buffer.byteLength);
          buffer = merged;
          const decoded = decodeIpcFrames(buffer);
          if (decoded.values.length >= 1) {
            clearTimeout(timer);
            socket.end();
            resolvePromise(decoded.values[0]);
          }
        });
        socket.on("error", rejectPromise);
      });
    try {
      const health = await rpc(encodeIpcFrame({ id: "h1", method: "health", token: "chan-token-1", params: {} }));
      expect(health).toMatchObject({ id: "h1", ok: true, result: { ok: true } });
      const scan = await rpc(encodeIpcFrame({ id: "s1", method: "vault.scan", token: "chan-token-1", params: { text: `x ${secret}` } }));
      expect(scan).toMatchObject({ id: "s1", ok: true, result: { leaked: true } });
      const denied = await rpc(encodeIpcFrame({ id: "d1", method: "health", token: "wrong", params: {} }));
      expect(denied).toMatchObject({ id: "d1", ok: false, error: { code: DiagCode.E_PERMISSION_DENIED } });
    } finally {
      await server.stop();
    }
  });
});
