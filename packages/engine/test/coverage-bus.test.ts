import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  type ServerConfig,
  canonicalizeJcs,
  decodeIpcFrames,
  encodeIpcFrame,
} from "@capcli/protocol";
import { assertSocketPathFitsCore, busSocketPath, chanSocketPath } from "../src/bus.core.js";
import { type KernelBusOptions, createKernelBus } from "../src/bus.wire.js";
import { grantPermit } from "../src/permit.wire.js";
import { serverBinCmdCore } from "../src/server-policy.core.js";
import { openEngineStore } from "../src/store-boot.wire.js";
import { withEngineDb } from "../src/store-txn.wire.js";
import { initRuntimeMeta } from "../src/store.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-bus-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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

const sha64 = "b".repeat(64);
const objSchema = { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} };

const makeBus = (servers: ServerConfig[], extra?: Partial<KernelBusOptions>) => {
  const dir = makeDir();
  const store = openEngineStore({ dbPath: join(dir, "private", "capcli.db"), policy: { kind: "bootstrap" } });
  initRuntimeMeta(store, "inst_bus", CONFIG);
  const registry = canonicalizeJcs({
    bundle_sha256: sha64,
    limits: DEFAULT_SYSTEM_LIMITS,
    blobs: DEFAULT_SYSTEM_BLOBS,
    cells: {
      order: {
        schema_ver: 1,
        concurrency: { mode: "singleton" },
        required_rights: [],
        state_schema: objSchema,
        transitions: {},
        messages: { create: { schema: objSchema, require_clean: false } },
        subscribes: {},
        prefetch: {},
      },
    },
    views: {},
    resources: {},
  });
  withEngineDb(store, "rw", (db) => {
    db.run(
      "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', 1000)",
      [sha64, registry],
    );
    db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [sha64]);
  });
  const bus = createKernelBus(store, { stateDir: dir, profile: "embedded", servers, nowMs: () => 100_000, ...extra });
  return { dir, store, bus };
};

const server = (id: string, kind: ServerConfig["kind"], extra?: Partial<ServerConfig>): ServerConfig => ({
  id,
  kind,
  data_dir: `private/servers/${id}`,
  read_after_write: false,
  max_restart_attempts: 0,
  ...extra,
});

describe("kernel bus methods", () => {
  test("embedded io/view handlers, health, repair, query, vault, register, log, outbox, swap, webhook", async () => {
    const { store, bus } = makeBus([server("io1", "io"), server("view1", "view")]);
    try {
      bus.registerEmbedded("io1", async (method) => {
        if (method === "health")
          return { id: "io1", ok: true, status: "up", high_water_commit_seq: 0, lag_commit_seq: 0, quarantined_count: 0 };
        if (method === "vault.scan") return { leaked: false };
        if (method === "vault.secret_set") return { set: true };
        if (method === "vault.reload") return { reloaded_count: 1 };
        if (method === "vault.check") return { ok: true, checked_count: 2 };
        return { ok: true };
      });
      bus.registerEmbedded("view1", async (method) => {
        if (method === "health")
          return { id: "view1", ok: true, status: "up", high_water_commit_seq: 0, lag_commit_seq: 0, quarantined_count: 0 };
        if (method === "repair") return { rebuilt: true, high_water_commit_seq: 3, quarantined_count: 1 };
        if (method === "query.route")
          return { items: [{ id: 1 }], pagination: { has_more: false, next_cursor: null }, read_epoch: 0, taint: "clean" };
        return { ok: true };
      });
      expect(bus.servers().length).toBe(2);
      expect(bus.kernelSocketPath).toContain(".sock");
      expect(await bus.handle("server.register", { id: "view1", kind: "view", views: ["order.summary"] })).toMatchObject({
        registered: true,
      });
      await expect(bus.handle("server.register", { id: "view1", kind: "io" })).rejects.toThrow("registered kind");
      await expect(bus.handle("server.register", { id: "missing", kind: "view" })).rejects.toThrow("unknown server");
      expect(await bus.health()).toMatchObject({ ok: true, status: "up", high_water_commit_seq: 0, degraded: false });
      expect(await bus.health("io1")).toMatchObject({ id: "io1", ok: true, status: "up" });
      await expect(bus.health("missing")).rejects.toThrow("unknown server");
      expect(await bus.handle("health", {})).toMatchObject({ ok: true, status: "up" });
      expect(await bus.repair({ provider: "view1" })).toMatchObject({ rebuilt: true });
      expect(await bus.handle("repair", { provider: "view1", drop_poison: true })).toMatchObject({ rebuilt: true });
      const routed = await bus.queryRoute({ provider: "view1", view: "summary", scope_key: "tenant", params: {} });
      expect(routed).toMatchObject({ items: [{ id: 1 }], taint: "clean", read_epoch: 0 });
      expect(
        await bus.handle("query.route", {
          provider: "order",
          view: "summary",
          scope_key: "tenant",
          params: {},
          max_taint: "clean",
          limit: 5,
        }),
      ).toMatchObject({ items: [{ id: 1 }], taint: "clean" });
      await expect(bus.queryRoute({ provider: "nope", view: "x", scope_key: "tenant", params: {} })).rejects.toThrow("no view server");
      expect(await bus.handle("vault.scan", { text: "hello" })).toEqual({ leaked: false });
      expect(await bus.handle("vault.secret_set", { vault_ref: "vault://a/b", secret: "x" })).toEqual({ set: true });
      expect(await bus.handle("vault.reload", { vault_refs: [] })).toEqual({ reloaded_count: 1 });
      expect(await bus.handle("vault.check", { vault_refs: ["vault://a/b", "vault://a/c"] })).toEqual({ ok: true, checked_count: 2 });
      await expect(bus.handle("vault.check", { vault_refs: [] }, { rights: [] })).rejects.toThrow("vault:*");
      expect(await bus.handle("log.snapshot", { mode: "state" })).toMatchObject({ entries: [], snapshot_commit_seq: 0 });
      expect(
        await bus.handle("log.snapshot", { mode: "history", cell_types: ["order"], scope_keys: ["tenant"], meta_tags: { a: "b" } }),
      ).toMatchObject({ entries: [], snapshot_commit_seq: 0 });
      expect(await bus.handle("log.tail", { after_seq: 0, limit: 10, mode: "state" })).toEqual({ entries: [], high_water_commit_seq: 0 });
      expect(await bus.handle("log.tail", { after_seq: 0, limit: 10, mode: "history", outcomes: ["committed"] })).toEqual({
        entries: [],
        high_water_commit_seq: 0,
      });
      expect(await bus.handle("outbox.claim", { resource_ids: [], limit: 1 })).toEqual({ leases: [] });
      expect(
        await bus.handle("outbox.complete", {
          io_id: "missing",
          attempts: 1,
          leased_until: 999999,
          status: "done",
          reply_payload: { ok: true, data: null },
        }),
      ).toEqual({
        settled: false,
      });
      expect(
        await bus.handle("outbox.complete", {
          io_id: "missing",
          attempts: 1,
          leased_until: 999999,
          status: "retry",
          error_code: "E_IO_UPSTREAM",
          next_deliver_at: 200_000,
          reply_payload: { ok: false, error_code: "E_IO_UPSTREAM" },
        }),
      ).toEqual({ settled: false });
      expect(await bus.handle("bundle.swap", { bundle_sha256: sha64, direction: "forward", schema_hash: "c".repeat(64) })).toMatchObject({
        to_sha: sha64,
      });
      await expect(
        bus.handle("bundle.swap", { bundle_sha256: "d".repeat(64), direction: "rollback", schema_hash: "c".repeat(64) }),
      ).rejects.toThrow("not an applied bundle");
      grantPermit(store, {
        root_id: "root",
        principal: "service",
        taint: "untrusted",
        scope_key: "tenant",
        rights: ["*"],
        turn_budget: 10,
        webhook_resource: "probe",
      });
      const admitted = await bus.handle("webhook.admit", {
        resource_id: "probe",
        target: "order.create",
        payload: {},
        signal_id: "sig_wh1",
        scope_key: "tenant",
        dedup_key: "wh:probe:evt:1",
        now_ms: 100_000,
      });
      expect(admitted).toMatchObject({ deduplicated: false });
      await expect(
        bus.handle("webhook.admit", {
          resource_id: "probe",
          target: "order.missing",
          payload: {},
          signal_id: "sig_wh2",
          scope_key: "tenant",
          now_ms: 100_000,
        }),
      ).rejects.toThrow("no registry message schema");
      await expect(
        bus.handle("webhook.admit", {
          resource_id: "missing",
          target: "order.create",
          payload: {},
          signal_id: "sig_wh3",
          scope_key: "tenant",
          now_ms: 100_000,
        }),
      ).rejects.toThrow();
    } finally {
      store.close();
    }
  });
  test("frames, rights denial, vault handler seam, start/stop socket", async () => {
    const { store, bus } = makeBus([server("io1", "io")], {
      vaultHandler: async (method: string) => (method === "vault.scan" ? { leaked: true, redacted: "[REDACTED]" } : { ok: true }),
    });
    try {
      bus.registerEmbedded("io1", async () => ({ status: "up", high_water_commit_seq: 0, lag_commit_seq: 0, quarantined_count: 0 }));
      const okFrame = await bus.handleFrame(encodeIpcFrame({ id: "1", method: "health", params: {} }));
      expect(decodeIpcFrames(okFrame).values[0]).toMatchObject({ id: "1", ok: true });
      const badFrame = await bus.handleFrame(encodeIpcFrame({ id: "2", method: "health", params: {} }).subarray(0, 3));
      expect(decodeIpcFrames(badFrame).values[0]).toMatchObject({ ok: false });
      const deniedFrame = await bus.handleFrame(encodeIpcFrame({ id: "3", method: "log.tail", params: {}, token: "wrong-token" }));
      expect(decodeIpcFrames(deniedFrame).values[0]).toMatchObject({ ok: false });
      await expect(bus.handle("log.tail", { after_seq: 0 }, { rights: [] })).rejects.toThrow();
      expect(await bus.handle("vault.scan", { text: "secret" })).toEqual({ leaked: true, redacted: "[REDACTED]" });
      await bus.start();
      await bus.stop();
    } finally {
      store.close();
    }
  });
  test("spawned server process exits and restart exhausts; bin sha guard", async () => {
    const dir = makeDir();
    const bin = join(dir, "fake-server.mjs");
    writeFileSync(bin, "process.exit(0);\n");
    chmodSync(bin, 0o755);
    const binSha = createHash("sha256").update(readFileSync(bin)).digest("hex");
    const { store, bus } = makeBus([server("view1", "view", { bin, bin_sha256: binSha })]);
    try {
      await bus.start();
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
      await bus.stop();
    } finally {
      store.close();
    }
    const bad = makeBus([server("view1", "view", { bin: join(dir, "missing-bin"), bin_sha256: "0".repeat(64) })]);
    try {
      await expect(bad.bus.start()).rejects.toThrow("bin not found");
      await bad.bus.stop();
    } finally {
      bad.store.close();
    }
    const shaBad = makeBus([server("view1", "view", { bin, bin_sha256: "0".repeat(64) })]);
    try {
      await expect(shaBad.bus.start()).rejects.toThrow("bin_sha256 mismatch");
      await shaBad.bus.stop();
    } finally {
      shaBad.store.close();
    }
    const missingExe = makeBus([server("view1", "view", { bin: join(dir, "missing-entry.exe"), bin_sha256: "0".repeat(64) })]);
    try {
      await expect(missingExe.bus.start()).rejects.toThrow("bin not found");
      await missingExe.bus.stop();
    } finally {
      missingExe.store.close();
    }
    const plainBin = join(dir, "plain-server");
    writeFileSync(plainBin, "process.exit(0);\n");
    chmodSync(plainBin, 0o644);
    const plainSha = createHash("sha256").update(readFileSync(plainBin)).digest("hex");
    const notExec = makeBus([server("view1", "view", { bin: plainBin, bin_sha256: plainSha })]);
    try {
      await expect(notExec.bus.start()).rejects.toThrow("not executable");
      await notExec.bus.stop();
    } finally {
      notExec.store.close();
    }
  });
});

describe("socket path cap", () => {
  test("bus and chan derivation fits short state dir, typed remedy over injected cap", () => {
    expect(busSocketPath("/tmp/state")).toBe("/tmp/state/private/bus.sock");
    expect(chanSocketPath("/tmp/state", "sql_view")).toBe("/tmp/state/private/servers/sql_view/chan.sock");
    expect(() => assertSocketPathFitsCore(busSocketPath("/tmp/state"), 103)).not.toThrow();
    const macTmpState = "/var/folders/ab/cdefghijklmnopqrstuvwxyz0123/T/capcli-test-abc123/state";
    expect(() => assertSocketPathFitsCore(chanSocketPath(macTmpState, "sql_view"), 103)).toThrow("shorter state dir");
    expect(() => assertSocketPathFitsCore(chanSocketPath(macTmpState, "sql_view"), 103)).toThrow("103-byte cap");
    expect(() => assertSocketPathFitsCore("/tmp/state/private/bus.sock", 10)).toThrow("over the 10-byte cap");
  });
  test("bus start rejects long state dir before listener or spawn", async () => {
    const { dir, store } = makeBus([]);
    try {
      const longBus = createKernelBus(store, {
        stateDir: join(dir, "x".repeat(96)),
        profile: "embedded",
        servers: [server("view1", "view")],
      });
      await expect(longBus.start()).rejects.toThrow("shorter state dir");
      await longBus.stop();
    } finally {
      store.close();
    }
  });
});

describe("serverBinCmdCore", () => {
  const selfExe = "/opt/bun";
  test("posix: script bins run via bun, other bins exec directly", () => {
    for (const platform of ["linux", "darwin"]) {
      expect(serverBinCmdCore({ binPath: "/srv/graph.mjs", selfExe, platform })).toEqual([selfExe, "/srv/graph.mjs"]);
      expect(serverBinCmdCore({ binPath: "/srv/graph.js", selfExe, platform })).toEqual([selfExe, "/srv/graph.js"]);
      expect(serverBinCmdCore({ binPath: "/srv/graph-server", selfExe, platform })).toEqual(["/srv/graph-server"]);
      expect(serverBinCmdCore({ binPath: "/srv/fake-server.sh", selfExe, platform })).toEqual(["/srv/fake-server.sh"]);
    }
  });
  test("win32: exe/com direct, cmd/bat via comspec, js/mjs via bun, hashed bin stays last", () => {
    const win = { selfExe: "C:\\bun\\bun.exe", platform: "win32", comspec: "C:\\Windows\\System32\\cmd.exe" };
    expect(serverBinCmdCore({ ...win, binPath: "C:\\srv\\graph.exe" })).toEqual(["C:\\srv\\graph.exe"]);
    expect(serverBinCmdCore({ ...win, binPath: "C:\\srv\\graph.COM" })).toEqual(["C:\\srv\\graph.COM"]);
    expect(serverBinCmdCore({ ...win, binPath: "C:\\srv\\graph.cmd" })).toEqual([win.comspec, "/c", "C:\\srv\\graph.cmd"]);
    expect(serverBinCmdCore({ ...win, binPath: "C:\\srv\\graph.BAT" })).toEqual([win.comspec, "/c", "C:\\srv\\graph.BAT"]);
    expect(serverBinCmdCore({ ...win, binPath: "C:\\srv\\graph.mjs" })).toEqual([win.selfExe, "C:\\srv\\graph.mjs"]);
    expect(serverBinCmdCore({ ...win, binPath: "C:\\srv\\graph.JS" })).toEqual([win.selfExe, "C:\\srv\\graph.JS"]);
    expect(serverBinCmdCore({ binPath: "C:\\srv\\graph.cmd", selfExe: win.selfExe, platform: "win32" })).toEqual([
      "cmd.exe",
      "/c",
      "C:\\srv\\graph.cmd",
    ]);
  });
  test("win32: extensionless and shell-script bins rejected typed", () => {
    for (const binPath of ["C:\\srv\\graph-server", "C:\\srv\\fake-server.sh", "C:\\srv\\graph.ps1"]) {
      expect(() => serverBinCmdCore({ binPath, selfExe: "C:\\bun\\bun.exe", platform: "win32" })).toThrow("not executable on win32");
    }
  });
  test("existence precedes extension and executable checks on injected win32 and posix", () => {
    const winSelf = "C:\\bun\\bun.exe";
    const file = { isFile: true, isSymbolicLink: false, mode: 0o755 };
    expect(() => serverBinCmdCore({ binPath: "C:\\srv\\missing-bin", selfExe: winSelf, platform: "win32", stat: null })).toThrow(
      "bin not found",
    );
    expect(() => serverBinCmdCore({ binPath: "C:\\srv\\missing-bin", selfExe: winSelf, platform: "win32", stat: null })).not.toThrow(
      "not executable",
    );
    expect(() => serverBinCmdCore({ binPath: "C:\\srv\\missing-entry.exe", selfExe: winSelf, platform: "win32", stat: null })).toThrow(
      "bin not found",
    );
    expect(() => serverBinCmdCore({ binPath: "C:\\srv\\graph-server", selfExe: winSelf, platform: "win32", stat: file })).toThrow(
      "not executable on win32",
    );
    expect(() => serverBinCmdCore({ binPath: "C:\\srv\\fake-server.sh", selfExe: winSelf, platform: "win32", stat: file })).toThrow(
      "not executable on win32",
    );
    expect(
      serverBinCmdCore({ binPath: "C:\\srv\\graph.exe", selfExe: winSelf, platform: "win32", stat: { ...file, mode: 0o644 } }),
    ).toEqual(["C:\\srv\\graph.exe"]);
    expect(() =>
      serverBinCmdCore({ binPath: "C:\\srv\\graph-server", selfExe: winSelf, platform: "win32", stat: { ...file, isSymbolicLink: true } }),
    ).toThrow("regular non-symlink");
    for (const platform of ["linux", "darwin"]) {
      expect(() => serverBinCmdCore({ binPath: "/srv/missing-bin", selfExe, platform, stat: null })).toThrow("bin not found");
      expect(() => serverBinCmdCore({ binPath: "/srv/graph-server", selfExe, platform, stat: { ...file, mode: 0o644 } })).toThrow(
        "is not executable",
      );
      expect(() => serverBinCmdCore({ binPath: "/srv/fake-server.sh", selfExe, platform, stat: { ...file, mode: 0o644 } })).toThrow(
        "chmod +x",
      );
      expect(serverBinCmdCore({ binPath: "/srv/graph-server", selfExe, platform, stat: file })).toEqual(["/srv/graph-server"]);
      expect(serverBinCmdCore({ binPath: "/srv/graph.mjs", selfExe, platform, stat: { ...file, mode: 0o644 } })).toEqual([
        selfExe,
        "/srv/graph.mjs",
      ]);
    }
  });
});
