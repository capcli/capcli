import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CapcliDomainError,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type SchemaNode,
  canonicalizeJcs,
  concatBytes,
  decodeIpcFrame,
  utf8Bytes,
  writeU32BeCore,
} from "@capcli/protocol";
import { sleepMs } from "@capcli/runtime";
import { admitSignal } from "../src/admit.wire.js";
import { createKernelBus } from "../src/bus.wire.js";
import type { EngineStore } from "../src/engine.types.js";
import { initRuntimeMeta, openEngineStore } from "../src/instance.wire.js";
import { grantPermit } from "../src/permit.wire.js";
import { inImmediateTxn } from "../src/store.wire.js";

const frameOf = (value: Record<string, unknown>): Uint8Array => {
  const payload = utf8Bytes(canonicalizeJcs(value));
  return concatBytes([writeU32BeCore(payload.byteLength), payload]);
};
const frameValue = (frame: Uint8Array): unknown => decodeIpcFrame(frame)?.value;

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-sup-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const CONFIG = JSON.stringify({
  env: "sim",
  mirror_sync: false,
  topology_mode: "standalone",
  journal_archive_mode: "disabled",
  sim: { mode: "mock" },
  endpoints: {},
  vault: { backend: "plaintext" },
  max_workers: 2,
  profile: "embedded",
  servers: [],
});
const openStore = (dir: string): EngineStore => {
  const store = openEngineStore(join(dir, "private", "capcli.db"), { kind: "bootstrap" });
  initRuntimeMeta(store, "inst_sup", CONFIG);
  return store;
};

const FAKE_SERVER = `import { writeFileSync, unlinkSync } from "node:fs";
const chan = process.env.CAPCLI_CHAN_SOCKET;
const token = process.env.CAPCLI_CHAN_TOKEN;
const kernel = process.env.CAPCLI_KERNEL_SOCKET;
const dataDir = process.env.CAPCLI_SERVER_DATA_DIR;
writeFileSync(dataDir + "/pid", String(process.pid));
const frame = (value) => {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
};
const decodeAll = (buf) => {
  const values = [];
  let rest = buf;
  while (rest.length >= 4) {
    const len = rest.readUInt32BE(0);
    if (rest.length < 4 + len) break;
    values.push(JSON.parse(rest.subarray(4, 4 + len).toString("utf8")));
    rest = rest.subarray(4 + len);
  }
  return { values, rest };
};
try { unlinkSync(chan); } catch {}
const partials = new Map();
Bun.listen({
  unix: chan,
  socket: {
    data(socket, chunk) {
      const prior = partials.get(socket) ?? Buffer.alloc(0);
      const { values, rest } = decodeAll(Buffer.concat([prior, chunk]));
      if (rest.length > 0) partials.set(socket, rest); else partials.delete(socket);
      for (const req of values) {
        if (req.token !== token) {
          socket.write(frame({ id: req.id, ok: false, error: { code: "E_PERMISSION_DENIED", message: "bad token", retryable: false } }));
          continue;
        }
        if (req.method === "health") socket.write(frame({ id: req.id, ok: true, result: { ok: true, status: "up", high_water_commit_seq: 0, lag_commit_seq: 0, quarantined_count: 0, degraded: false, rebuilding: false } }));
        else if (req.method === "query.route")
          socket.write(frame({ id: req.id, ok: true, result: { items: [{ id: "n1" }], pagination: { has_more: false, next_cursor: null }, read_epoch: 0, taint: "clean" } }));
        else if (req.method === "repair")
          socket.write(frame({ id: req.id, ok: true, result: { rebuilt: true, high_water_commit_seq: 0, quarantined_count: 0 } }));
        else socket.write(frame({ id: req.id, ok: false, error: { code: "E_CONTRACT_VIOLATION", message: "unknown method", retryable: false } }));
      }
    },
    close(socket) { partials.delete(socket); },
  },
});
const register = await Bun.connect({
  unix: kernel,
  socket: { data() {}, error() {}, close() {} },
});
register.write(frame({ id: "reg1", method: "server.register", token, params: { id: "graph", kind: "view", views: ["nodes"], health: { ok: true, status: "up", high_water_commit_seq: 0, lag_commit_seq: 0, quarantined_count: 0, degraded: false, rebuilding: false } } }));
setInterval(() => {}, 60_000);
`;

const waitFor = async (label: string, fn: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleepMs(25);
  }
  throw new Error(`timed out waiting for ${label}`);
};

describe("supervisor external view server", () => {
  test("spawn, register, query, SIGKILL -> E_IO_UPSTREAM + emit ok, auto-restart, repair", async () => {
    const dir = makeDir();
    const binPath = join(dir, "graph-server.mjs");
    writeFileSync(binPath, FAKE_SERVER);
    chmodSync(binPath, 0o755);
    const binSha = createHash("sha256").update(readFileSync(binPath)).digest("hex");
    const store = openStore(dir);
    const bus = createKernelBus(store, {
      state_dir: dir,
      profile: "embedded",
      servers: [
        {
          id: "graph",
          kind: "view",
          bin: binPath,
          bin_sha256: binSha,
          data_dir: "private/servers/graph",
          read_after_write: false,
          max_restart_attempts: 5,
        },
      ],
      request_timeout_ms: 2_000,
    });
    try {
      await bus.start();
      await waitFor("registration", () => bus.servers()[0]?.registered_at_ms !== null);
      expect(bus.servers()[0]?.views).toEqual(["graph.nodes"]);
      const first = await bus.queryRoute({ provider: "graph", view: "nodes", scope_key: "tenant", params: {} });
      expect(first.items).toEqual([{ id: "n1" }]);
      const health = await bus.health("graph");
      expect(health.ok).toBe(true);

      const pidPath = join(dir, "private", "servers", "graph", "pid");
      await waitFor("pid file", () => existsSync(pidPath));
      const pid = Number(readFileSync(pidPath, "utf8"));
      process.kill(pid, "SIGKILL");

      const permit_id = grantPermit(store, {
        root_id: "root",
        principal: "human",
        taint: "clean",
        scope_key: "tenant",
        rights: ["*"],
        turn_budget: 100,
      }).permit_id;
      const schema: SchemaNode = {
        kind: "object",
        properties: { id: { kind: "primitive", primitive: "string", meta: {} } },
        required: ["id"],
        additional_properties: false,
        meta: {},
      };
      const admitted = await admitSignal(
        store,
        {
          target: "starter.ping",
          payload: { id: "x" },
          schema,
          permit_id: permit_id,
          signal_id: "sig_down",
          corr_id: "c1",
          taint: "clean",
          scope_key: "tenant",
        },
        Date.now(),
        {
          mode: "isolated",
          mirror: null,
          vault_scan: async () => ({ leaked: false }),
          sql_view_query: async () => {
            throw new Error("no sql view in test");
          },
          require_vault_scan: false,
        },
      );
      expect(admitted.deduplicated).toBe(false);

      const downCode = await bus.queryRoute({ provider: "graph", view: "nodes", scope_key: "tenant", params: {} }).then(
        () => "NO_ERROR",
        (err: unknown) => (err instanceof CapcliDomainError ? err.diagnostic.code : "RAW"),
      );
      expect(downCode).toBe(DiagCode.E_IO_UPSTREAM);

      await waitFor("restart query", async () => {
        try {
          const res = await bus.queryRoute({ provider: "graph", view: "nodes", scope_key: "tenant", params: {} });
          return res.items.length === 1;
        } catch {
          return false;
        }
      });
      const repair = await bus.handle("repair", { provider: "graph" });
      expect(repair).toMatchObject({ rebuilt: true });
    } finally {
      await bus.stop();
      store.close();
    }
  }, 30_000);

  test("bin_sha256 mismatch refuses spawn typed", async () => {
    const dir = makeDir();
    const binPath = join(dir, "graph-server.mjs");
    writeFileSync(binPath, FAKE_SERVER);
    chmodSync(binPath, 0o755);
    const store = openStore(dir);
    const bus = createKernelBus(store, {
      state_dir: dir,
      profile: "embedded",
      servers: [
        {
          id: "graph",
          kind: "view",
          bin: binPath,
          bin_sha256: "0".repeat(64),
          data_dir: "private/servers/graph",
          read_after_write: false,
          max_restart_attempts: 1,
        },
      ],
    });
    try {
      const code = await bus.start().then(
        () => "NO_ERROR",
        (err: unknown) => (err instanceof CapcliDomainError ? err.diagnostic.code : "RAW"),
      );
      expect(code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    } finally {
      await bus.stop();
      store.close();
    }
  });
});

describe("bus handle surface", () => {
  test("deleted bundle swap method, vault handler forwarding, register kind mismatch, frame token law", async () => {
    const dir = makeDir();
    const store = openStore(dir);
    const sha = "d".repeat(64);
    inImmediateTxn(store, (db) => {
      const registry_json = canonicalizeJcs({
        bundle_sha256: sha,
        limits: DEFAULT_SYSTEM_LIMITS,
        blobs: DEFAULT_SYSTEM_BLOBS,
        cells: {},
        views: {},
        resources: {},
      });
      db.run(
        "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', 1)",
        [sha, registry_json],
      );
    });
    const bus = createKernelBus(store, {
      state_dir: dir,
      profile: "embedded",
      servers: [{ id: "graph", kind: "view", data_dir: "private/servers/graph", read_after_write: false, max_restart_attempts: 1 }],
      vault_handler: {
        health: async () => ({
          ok: true,
          status: "up",
          high_water_commit_seq: 0,
          lag_commit_seq: 0,
          quarantined_count: 0,
          degraded: false,
          rebuilding: false,
        }),
        "vault.scan": async (req) =>
          req.text === "secret" ? { leaked: true, redacted: "[REDACTED]", confidence: "high", kind: "raw" } : { leaked: false },
        "vault.secret_set": async (req) => ({ vault_ref: req.vault_ref, set: true, vault_backend: "plaintext", source: "vault_file" }),
        "vault.reload": async () => ({ reloaded_count: 0, vault_backend: "plaintext", env_sourced_refs: [] }),
        "vault.check": async (req) => ({ ok: true, checked_count: req.vault_refs.length }),
      },
    });
    try {
      const swapFrame = frameOf({
        id: "swap",
        method: ["bundle", "swap"].join("."),
        params: { bundle_sha256: sha, direction: "forward", schema_hash: "e".repeat(64) },
      });
      expect(frameValue(await bus.handleFrame(swapFrame))).toMatchObject({ ok: false });
      const tail = await bus.handle("log.tail", { after_seq: 0, limit: 10, mode: "state" });
      expect(JSON.stringify(tail)).not.toContain("bundle_changed");
      const scan = await bus.handle("vault.scan", { text: "secret" });
      expect(scan).toMatchObject({ leaked: true });
      const mismatch = await bus
        .handle("server.register", {
          id: "graph",
          kind: "io",
          views: [],
          health: {
            ok: true,
            status: "up",
            high_water_commit_seq: 0,
            lag_commit_seq: 0,
            quarantined_count: 0,
            degraded: false,
            rebuilding: false,
          },
        })
        .then(
          () => "NO_ERROR",
          (err: unknown) => (err instanceof CapcliDomainError ? err.diagnostic.code : "RAW"),
        );
      expect(mismatch).toBe(DiagCode.E_CONTRACT_VIOLATION);
      const badToken = frameValue(await bus.handleFrame(frameOf({ id: "f1", method: "health", token: "wrong", params: {} })));
      expect(badToken).toMatchObject({ id: "f1", ok: false, error: { code: DiagCode.E_PERMISSION_DENIED } });
      const snapshot = await bus.handle("log.snapshot", { mode: "state" });
      expect(snapshot).toMatchObject({ snapshot_commit_seq: 0, bundle_sha: null });
    } finally {
      await bus.stop();
      store.close();
    }
  });
});
