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
  concatBytes,
  decodeIpcFrame,
  utf8Bytes,
  writeU32BeCore,
} from "@capcli/protocol";
import { assertSocketPathFitsCore, busSocketPath, chanSocketPath } from "../src/bus.core.js";
import { serverBinCmdCore } from "../src/bus.core.js";
import { type KernelBusOptions, createKernelBus } from "../src/bus.wire.js";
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
  const store = openEngineStore(join(dir, "private", "capcli.db"), { kind: "bootstrap" });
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
  inImmediateTxn(store, (db) => {
    db.run(
      "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', 1000)",
      [sha64, registry],
    );
    db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [sha64]);
  });
  const bus = createKernelBus(store, { state_dir: dir, profile: "embedded", servers, now_ms: () => 100_000, ...extra });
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
      bus.registerEmbedded("io1", {
        health: async () => ({
          id: "io1",
          ok: true,
          status: "up",
          high_water_commit_seq: 0,
          lag_commit_seq: 0,
          quarantined_count: 0,
          degraded: false,
          rebuilding: false,
        }),
        "vault.scan": async () => ({ leaked: false }),
        "vault.secret_set": async (req) => ({ vault_ref: req.vault_ref, set: true, vault_backend: "plaintext", source: "vault_file" }),
        "vault.reload": async () => ({ reloaded_count: 1, vault_backend: "plaintext", env_sourced_refs: [] }),
        "vault.check": async () => ({ ok: true, checked_count: 2 }),
      });
      bus.registerEmbedded("view1", {
        health: async () => ({
          id: "view1",
          ok: true,
          status: "up",
          high_water_commit_seq: 0,
          lag_commit_seq: 0,
          quarantined_count: 0,
          degraded: false,
          rebuilding: false,
        }),
        repair: async () => ({ rebuilt: true, high_water_commit_seq: 3, quarantined_count: 1 }),
        "query.route": async () => ({
          items: [{ id: 1 }],
          pagination: { has_more: false, next_cursor: null },
          read_epoch: 0,
          taint: "clean",
        }),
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
      expect(await bus.handle("vault.secret_set", { vault_ref: "vault://a/b", secret: "x" })).toEqual({
        vault_ref: "vault://a/b",
        set: true,
        vault_backend: "plaintext",
        source: "vault_file",
      });
      expect(await bus.handle("vault.reload", { vault_refs: [] })).toEqual({
        reloaded_count: 1,
        vault_backend: "plaintext",
        env_sourced_refs: [],
      });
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
      for (const [bundle_sha256, direction] of [
        [sha64, "forward"],
        ["d".repeat(64), "rollback"],
      ] as const) {
        const swapFrame = frameOf({
          id: "swap",
          method: ["bundle", "swap"].join("."),
          params: { bundle_sha256, direction, schema_hash: "c".repeat(64) },
        });
        expect(frameValue(await bus.handleFrame(swapFrame))).toMatchObject({ ok: false });
      }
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
  test("aggregate health carries rebuilding and down crash fields in closed union", async () => {
    const { store, bus } = makeBus([server("io1", "io"), server("view1", "view")]);
    try {
      bus.registerEmbedded("io1", {
        health: async () => ({
          ok: true,
          status: "up",
          high_water_commit_seq: 0,
          lag_commit_seq: 0,
          quarantined_count: 0,
          degraded: false,
          rebuilding: false,
        }),
      });
      bus.registerEmbedded("view1", {
        health: async () => ({
          ok: true,
          status: "rebuilding",
          high_water_commit_seq: 0,
          lag_commit_seq: 0,
          quarantined_count: 0,
          degraded: false,
          rebuilding: true,
        }),
      });
      expect(await bus.health()).toMatchObject({ status: "rebuilding", rebuilding: true, degraded: false, ok: true });
      await bus.handle("server.register", {
        id: "view1",
        kind: "view",
        health: {
          status: "down",
          ok: false,
          high_water_commit_seq: 0,
          degraded: true,
          rebuilding: false,
          last_exit_code: 7,
          last_crash_at: 42,
        },
      });
      bus.registerEmbedded("view1", {
        health: async () => ({
          status: "down",
          ok: false,
          high_water_commit_seq: 0,
          lag_commit_seq: 0,
          quarantined_count: 0,
          degraded: true,
          rebuilding: false,
          last_exit_code: 7,
          last_crash_at: 42,
        }),
      });
      expect(await bus.health("view1")).toMatchObject({ status: "down", ok: false, last_exit_code: 7, last_crash_at: 42 });
      expect(await bus.health()).toMatchObject({ status: "degraded", degraded: true, rebuilding: false, ok: false });
    } finally {
      store.close();
    }
  });
  test("frames, rights denial, vault handler seam, start/stop socket", async () => {
    const { store, bus } = makeBus([server("io1", "io")], {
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
        "vault.scan": async () => ({ leaked: true, redacted: "[REDACTED]", confidence: "high", kind: "raw" }),
        "vault.secret_set": async (req) => ({ vault_ref: req.vault_ref, set: true, vault_backend: "plaintext", source: "vault_file" }),
        "vault.reload": async () => ({ reloaded_count: 0, vault_backend: "plaintext", env_sourced_refs: [] }),
        "vault.check": async (req) => ({ ok: true, checked_count: req.vault_refs.length }),
      },
    });
    try {
      bus.registerEmbedded("io1", {
        health: async () => ({
          ok: true,
          status: "up",
          high_water_commit_seq: 0,
          lag_commit_seq: 0,
          quarantined_count: 0,
          degraded: false,
          rebuilding: false,
        }),
      });
      const okFrame = await bus.handleFrame(frameOf({ id: "1", method: "health", params: {} }));
      expect(frameValue(okFrame)).toMatchObject({ id: "1", ok: true });
      const badFrame = await bus.handleFrame(frameOf({ id: "2", method: "health", params: {} }).subarray(0, 3));
      expect(frameValue(badFrame)).toMatchObject({ ok: false });
      const deniedFrame = await bus.handleFrame(frameOf({ id: "3", method: "log.tail", params: {}, token: "wrong-token" }));
      expect(frameValue(deniedFrame)).toMatchObject({ ok: false });
      await expect(bus.handle("log.tail", { after_seq: 0 }, { rights: [] })).rejects.toThrow();
      await expect(bus.handle("log.tail", { after_seq: 0, mode: "state" })).rejects.toThrow("limit");
      await expect(bus.handle("log.tail", { after_seq: 0, limit: 1 })).rejects.toThrow("mode");
      await expect(bus.handle("log.snapshot", {})).rejects.toThrow("mode");
      await expect(bus.handle("outbox.claim", { resource_ids: [] })).rejects.toThrow("limit");
      const swapFrame = frameOf({ id: "swap", method: ["bundle", "swap"].join("."), params: { bundle_sha256: sha64 } });
      expect(frameValue(await bus.handleFrame(swapFrame))).toMatchObject({ ok: false });
      await expect(bus.handle("repair", { provider: "io1", drop_poison: "yes" })).rejects.toThrow("drop_poison");
      await expect(
        bus.handle("webhook.admit", { resource_id: "probe", target: "order.create", payload: {}, signal_id: "s1", scope_key: "tenant" }),
      ).rejects.toThrow("now_ms");
      await expect(
        bus.handle("webhook.admit", { resource_id: "probe", target: "order.create", signal_id: "s1", scope_key: "tenant", now_ms: 1 }),
      ).rejects.toThrow("payload");
      await expect(
        bus.handle("server.register", { id: "io1", kind: "io", health: { ok: true, high_water_commit_seq: 0 } }),
      ).rejects.toThrow("status");
      expect(await bus.handle("vault.scan", { text: "secret" })).toEqual({
        leaked: true,
        redacted: "[REDACTED]",
        confidence: "high",
        kind: "raw",
      });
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
        state_dir: join(dir, "x".repeat(96)),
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
      expect(serverBinCmdCore({ bin_path: "/srv/graph.mjs", self_exe: selfExe, platform })).toEqual([selfExe, "/srv/graph.mjs"]);
      expect(serverBinCmdCore({ bin_path: "/srv/graph.js", self_exe: selfExe, platform })).toEqual([selfExe, "/srv/graph.js"]);
      expect(serverBinCmdCore({ bin_path: "/srv/graph-server", self_exe: selfExe, platform })).toEqual(["/srv/graph-server"]);
      expect(serverBinCmdCore({ bin_path: "/srv/fake-server.sh", self_exe: selfExe, platform })).toEqual(["/srv/fake-server.sh"]);
    }
  });
  test("win32: exe/com direct, cmd/bat via comspec, js/mjs via bun, hashed bin stays last", () => {
    const win = { self_exe: "C:\\bun\\bun.exe", platform: "win32", comspec: "C:\\Windows\\System32\\cmd.exe" };
    expect(serverBinCmdCore({ ...win, bin_path: "C:\\srv\\graph.exe" })).toEqual(["C:\\srv\\graph.exe"]);
    expect(serverBinCmdCore({ ...win, bin_path: "C:\\srv\\graph.COM" })).toEqual(["C:\\srv\\graph.COM"]);
    expect(serverBinCmdCore({ ...win, bin_path: "C:\\srv\\graph.cmd" })).toEqual([win.comspec, "/c", "C:\\srv\\graph.cmd"]);
    expect(serverBinCmdCore({ ...win, bin_path: "C:\\srv\\graph.BAT" })).toEqual([win.comspec, "/c", "C:\\srv\\graph.BAT"]);
    expect(serverBinCmdCore({ ...win, bin_path: "C:\\srv\\graph.mjs" })).toEqual([win.self_exe, "C:\\srv\\graph.mjs"]);
    expect(serverBinCmdCore({ ...win, bin_path: "C:\\srv\\graph.JS" })).toEqual([win.self_exe, "C:\\srv\\graph.JS"]);
    expect(serverBinCmdCore({ bin_path: "C:\\srv\\graph.cmd", self_exe: win.self_exe, platform: "win32" })).toEqual([
      "cmd.exe",
      "/c",
      "C:\\srv\\graph.cmd",
    ]);
  });
  test("win32: extensionless and shell-script bins rejected typed", () => {
    for (const binPath of ["C:\\srv\\graph-server", "C:\\srv\\fake-server.sh", "C:\\srv\\graph.ps1"]) {
      expect(() => serverBinCmdCore({ bin_path: binPath, self_exe: "C:\\bun\\bun.exe", platform: "win32" })).toThrow(
        "not executable on win32",
      );
    }
  });
  test("existence precedes extension and executable checks on injected win32 and posix", () => {
    const winSelf = "C:\\bun\\bun.exe";
    const file = { isFile: true, isSymbolicLink: false, mode: 0o755 };
    expect(() => serverBinCmdCore({ bin_path: "C:\\srv\\missing-bin", self_exe: winSelf, platform: "win32", stat: null })).toThrow(
      "bin not found",
    );
    expect(() => serverBinCmdCore({ bin_path: "C:\\srv\\missing-bin", self_exe: winSelf, platform: "win32", stat: null })).not.toThrow(
      "not executable",
    );
    expect(() => serverBinCmdCore({ bin_path: "C:\\srv\\missing-entry.exe", self_exe: winSelf, platform: "win32", stat: null })).toThrow(
      "bin not found",
    );
    expect(() => serverBinCmdCore({ bin_path: "C:\\srv\\graph-server", self_exe: winSelf, platform: "win32", stat: file })).toThrow(
      "not executable on win32",
    );
    expect(() => serverBinCmdCore({ bin_path: "C:\\srv\\fake-server.sh", self_exe: winSelf, platform: "win32", stat: file })).toThrow(
      "not executable on win32",
    );
    expect(
      serverBinCmdCore({ bin_path: "C:\\srv\\graph.exe", self_exe: winSelf, platform: "win32", stat: { ...file, mode: 0o644 } }),
    ).toEqual(["C:\\srv\\graph.exe"]);
    expect(() =>
      serverBinCmdCore({
        bin_path: "C:\\srv\\graph-server",
        self_exe: winSelf,
        platform: "win32",
        stat: { ...file, isSymbolicLink: true },
      }),
    ).toThrow("regular non-symlink");
    for (const platform of ["linux", "darwin"]) {
      expect(() => serverBinCmdCore({ bin_path: "/srv/missing-bin", self_exe: selfExe, platform, stat: null })).toThrow("bin not found");
      expect(() =>
        serverBinCmdCore({ bin_path: "/srv/graph-server", self_exe: selfExe, platform, stat: { ...file, mode: 0o644 } }),
      ).toThrow("is not executable");
      expect(() =>
        serverBinCmdCore({ bin_path: "/srv/fake-server.sh", self_exe: selfExe, platform, stat: { ...file, mode: 0o644 } }),
      ).toThrow("chmod +x");
      expect(serverBinCmdCore({ bin_path: "/srv/graph-server", self_exe: selfExe, platform, stat: file })).toEqual(["/srv/graph-server"]);
      expect(serverBinCmdCore({ bin_path: "/srv/graph.mjs", self_exe: selfExe, platform, stat: { ...file, mode: 0o644 } })).toEqual([
        selfExe,
        "/srv/graph.mjs",
      ]);
    }
  });
});
