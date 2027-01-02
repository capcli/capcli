import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CapcliDomainError,
  DiagCode,
  type ServerConfig,
  canonicalizeJcs,
  concatBytes,
  decodeIpcFrame,
  registeredViewKeyCore,
  utf8Bytes,
  writeU32BeCore,
} from "@capcli/protocol";
import { ipcSocketRequest, sleepMs } from "@capcli/runtime";
import { createIpcFrameCodec } from "@capcli/wire";
import { busSocketPath, envForServerKind, spawnPolicyForServerKind } from "../src/bus-launch.core.js";
import { normalizeRegisteredViewsCore, rightsForServerKindCore } from "../src/bus.core.js";

import { createKernelBus } from "../src/bus.wire.js";
import { startServerSupervisor } from "../src/bus.wire.js";
import type { EngineStore } from "../src/engine.types.js";
import { parseRuntimeInstanceConfigCore } from "../src/instance-config.wire.js";
import { initRuntimeMeta, openEngineStore } from "../src/instance.wire.js";

const frameOf = (value: Record<string, unknown>): Uint8Array => {
  const payload = utf8Bytes(canonicalizeJcs(value));
  return concatBytes([writeU32BeCore(payload.byteLength), payload]);
};
const frameValue = (frame: Uint8Array): unknown => decodeIpcFrame(frame)?.value;

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-ext-"));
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
  initRuntimeMeta(store, "inst_ext", CONFIG);
  return store;
};

const shaOf = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? err.diagnostic.code : `RAW:${err instanceof Error ? err.message : String(err)}`;
  }
};

const waitFor = async (label: string, fn: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleepMs(25);
  }
  throw new Error(`timed out waiting for ${label}`);
};

const baseConfig = (servers: readonly unknown[], profile = "embedded"): string =>
  JSON.stringify({
    env: "sim",
    mirror_sync: false,
    topology_mode: "standalone",
    journal_archive_mode: "disabled",
    sim: { mode: "mock" },
    endpoints: {},
    vault: { backend: "plaintext" },
    max_workers: 2,
    profile,
    servers,
  });

const withoutKeys = (obj: Readonly<Record<string, unknown>>, ...keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(obj).filter(([key]) => !keys.includes(key)));

const sinkServerJson = (extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> => ({
  id: "audit",
  kind: "sink",
  bin: "private/extensions/audit/entry.js",
  bin_sha256: "a".repeat(64),
  data_dir: "private/servers/audit",
  read_after_write: false,
  max_restart_attempts: 2,
  ...extra,
});

describe("instance config server hardening", () => {
  test("sink with env, max_mem_mb, uid, gid parses; absolute bin parses", () => {
    const parsed = parseRuntimeInstanceConfigCore(
      baseConfig([sinkServerJson({ max_mem_mb: 256, uid: 0, gid: 1000, env: { OTEL_ENDPOINT: "https://example.invalid" } })]),
    );
    expect(parsed.servers[0]).toMatchObject({
      kind: "sink",
      max_mem_mb: 256,
      uid: 0,
      gid: 1000,
      env: { OTEL_ENDPOINT: "https://example.invalid" },
    });
    const absolute = parseRuntimeInstanceConfigCore(baseConfig([sinkServerJson({ bin: "/opt/audit/entry.js" })]));
    expect(absolute.servers[0]?.bin).toBe("/opt/audit/entry.js");
  });

  test("gov and surface kinds rejected", () => {
    for (const kind of ["gov", "surface"]) {
      const server = { id: "x1", kind, data_dir: "private/servers/x1", read_after_write: false, max_restart_attempts: 1 };
      expect(codeOf(() => parseRuntimeInstanceConfigCore(baseConfig([server])))).not.toBe("NO_ERROR");
    }
  });

  test("bare npm, escaping, foreign-extension, and workspace-relative bins rejected", () => {
    for (const bin of [
      "@capcli/ext-graph",
      "ext-graph",
      "./dist/entry.js",
      "bin/entry.js",
      "private/extensions/audit/../entry.js",
      "private/extensions/other/entry.js",
      "private/extensions/audit",
      "private/extensions/audit/",
      "private\\extensions\\audit\\entry.js",
    ]) {
      expect(codeOf(() => parseRuntimeInstanceConfigCore(baseConfig([sinkServerJson({ bin })])))).not.toBe("NO_ERROR");
    }
  });

  test("bin and bin_sha256 requirements per kind and profile", () => {
    const noBin = withoutKeys(sinkServerJson(), "bin", "bin_sha256");
    expect(codeOf(() => parseRuntimeInstanceConfigCore(baseConfig([noBin])))).not.toBe("NO_ERROR");
    const noSha = withoutKeys(sinkServerJson(), "bin_sha256");
    expect(codeOf(() => parseRuntimeInstanceConfigCore(baseConfig([noSha])))).not.toBe("NO_ERROR");
    const viewNoSha = withoutKeys(
      {
        ...sinkServerJson(),
        id: "graph",
        kind: "view",
        bin: "private/extensions/graph/entry.js",
        data_dir: "private/servers/graph",
      },
      "bin_sha256",
    );
    expect(codeOf(() => parseRuntimeInstanceConfigCore(baseConfig([viewNoSha])))).not.toBe("NO_ERROR");
    const ioBin = {
      id: "io",
      kind: "io",
      bin: "/opt/io-server",
      data_dir: "private/servers/io",
      read_after_write: false,
      max_restart_attempts: 1,
    };
    expect(codeOf(() => parseRuntimeInstanceConfigCore(baseConfig([ioBin], "isolated")))).not.toBe("NO_ERROR");
    expect(parseRuntimeInstanceConfigCore(baseConfig([ioBin])).servers[0]?.bin).toBe("/opt/io-server");
    const shaNoBin = withoutKeys({ ...ioBin, bin_sha256: "b".repeat(64) }, "bin");
    expect(codeOf(() => parseRuntimeInstanceConfigCore(baseConfig([shaNoBin])))).not.toBe("NO_ERROR");
  });

  test("banned env keys, non-string env values, and invalid env keys rejected", () => {
    for (const key of [
      "CAPCLI_TOKEN",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "BUN_OPTIONS",
      "NODE_OPTIONS",
      "NODE_OPTIONS_EXTRA",
      "PATH",
      "HOME",
      "SHELL",
      "USER",
      "LOGNAME",
      "TMPDIR",
      "Path",
      "home",
      "capcli_token",
      "ld_preload",
      "SystemRoot",
      "COMSPEC",
      "PATHEXT",
      "USERPROFILE",
      "TEMP",
    ]) {
      expect(codeOf(() => parseRuntimeInstanceConfigCore(baseConfig([sinkServerJson({ env: { [key]: "x" } })])))).not.toBe("NO_ERROR");
    }
    expect(codeOf(() => parseRuntimeInstanceConfigCore(baseConfig([sinkServerJson({ env: { OK_KEY: 1 } })])))).not.toBe("NO_ERROR");
    expect(codeOf(() => parseRuntimeInstanceConfigCore(baseConfig([sinkServerJson({ env: { "1BAD": "x" } })])))).not.toBe("NO_ERROR");
    expect(codeOf(() => parseRuntimeInstanceConfigCore(baseConfig([sinkServerJson({ env: "nope" })])))).not.toBe("NO_ERROR");
  });

  test("max_mem_mb, uid, gid, data_dir, and closed keys validated", () => {
    for (const extra of [{ max_mem_mb: 0 }, { max_mem_mb: -1 }, { max_mem_mb: 1.5 }, { max_mem_mb: "256" }, { uid: -1 }, { gid: 0.5 }]) {
      expect(codeOf(() => parseRuntimeInstanceConfigCore(baseConfig([sinkServerJson(extra)])))).not.toBe("NO_ERROR");
    }
    expect(
      codeOf(() => parseRuntimeInstanceConfigCore(baseConfig([sinkServerJson({ data_dir: "private/servers/audit/nested" })]))),
    ).not.toBe("NO_ERROR");
    expect(codeOf(() => parseRuntimeInstanceConfigCore(baseConfig([sinkServerJson({ max_memory_mb: 256 })])))).not.toBe("NO_ERROR");
  });
});

describe("bus core contracts", () => {
  test("sink rights are journal-only and registered view key is single-sourced", () => {
    expect(rightsForServerKindCore("sink")).toEqual(["view:journal"]);
    expect(registeredViewKeyCore("graph", "nodes")).toBe("graph.nodes");
    expect(normalizeRegisteredViewsCore("graph", ["nodes", "order.summary", "nodes"])).toEqual(["graph.nodes", "order.summary"]);
    expect(spawnPolicyForServerKind("sink", "/state", "audit").network).toBe("host");
    expect(spawnPolicyForServerKind("view", "/state", "graph").network).toBe("none");
  });

  test("envForServerKind merges allowlisted server env and rejects banned keys", () => {
    expect(envForServerKind("sink", { PATH: "/usr/bin", CAPCLI_VAULT_KEY: "k" }, { OTEL_ENDPOINT: "https://example.invalid" })).toEqual({
      PATH: "/usr/bin",
      OTEL_ENDPOINT: "https://example.invalid",
    });
    expect(codeOf(() => envForServerKind("sink", undefined, { LD_PRELOAD: "/tmp/x.so" }))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(codeOf(() => envForServerKind("view", undefined, { CAPCLI_CHAN_TOKEN: "x" }))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });
});

const SINK_SCRIPT = [
  'import { writeFileSync } from "node:fs";',
  "const dataDir = process.env.CAPCLI_SERVER_DATA_DIR;",
  "writeFileSync(dataDir + '/env.json', JSON.stringify({",
  "  chan: process.env.CAPCLI_CHAN_SOCKET ?? null,",
  "  otel: process.env.OTEL_ENDPOINT ?? null,",
  "  serverId: process.env.CAPCLI_SERVER_ID ?? null,",
  "}));",
  "const frame = (value) => {",
  "  const payload = Buffer.from(JSON.stringify(value), 'utf8');",
  "  const header = Buffer.alloc(4);",
  "  header.writeUInt32BE(payload.length, 0);",
  "  return Buffer.concat([header, payload]);",
  "};",
  "const socket = await Bun.connect({ unix: process.env.CAPCLI_KERNEL_SOCKET, socket: { data() {}, error() {}, close() {} } });",
  "socket.write(frame({ id: 'hb1', method: 'server.register', token: process.env.CAPCLI_CHAN_TOKEN, params: {",
  "  id: 'audit', kind: 'sink',",
  "  health: { ok: true, status: 'degraded', high_water_commit_seq: 0, lag_commit_seq: 0, quarantined_count: 2, degraded: true, rebuilding: false },",
  "} }));",
  "setInterval(() => {}, 60000);",
  "",
].join("\n");

const writeSinkBin = (dir: string, script: string): string => {
  const extDir = join(dir, "private", "extensions", "audit");
  mkdirSync(extDir, { recursive: true });
  const binPath = join(extDir, "entry.js");
  writeFileSync(binPath, script);
  return binPath;
};

const sinkConfig = (binPath: string, extra: Partial<ServerConfig> = {}): ServerConfig => ({
  id: "audit",
  kind: "sink",
  bin: "private/extensions/audit/entry.js",
  bin_sha256: shaOf(binPath),
  data_dir: "private/servers/audit",
  read_after_write: false,
  max_restart_attempts: 2,
  ...extra,
});

describe("sink spawn, heartbeat health, and routing", () => {
  test("sink spawns without chan socket, heartbeats via server.register, query route skips it", async () => {
    const dir = makeDir();
    const binPath = writeSinkBin(dir, SINK_SCRIPT);
    const store = openStore(dir);
    const bus = createKernelBus(store, {
      state_dir: dir,
      profile: "embedded",
      servers: [sinkConfig(binPath, { env: { OTEL_ENDPOINT: "https://example.invalid" }, max_mem_mb: 4096 })],
      request_timeout_ms: 2_000,
    });
    try {
      await bus.start();
      await waitFor("sink heartbeat", async () => (await bus.health("audit")).ok);
      const health = await bus.health("audit");
      expect(health).toMatchObject({ id: "audit", ok: true, status: "degraded", quarantined_count: 2, degraded: true });
      const dataDir = join(dir, "private", "servers", "audit");
      expect(existsSync(join(dataDir, "chan.sock"))).toBe(false);
      const envDump: unknown = JSON.parse(readFileSync(join(dataDir, "env.json"), "utf8"));
      expect(envDump).toEqual({ chan: null, otel: "https://example.invalid", serverId: "audit" });
      const routed = await bus.queryRoute({ provider: "audit", view: "anything", scope_key: "tenant", params: {} }).then(
        () => "NO_ERROR",
        (err: unknown) => (err instanceof CapcliDomainError ? err.diagnostic.code : "RAW"),
      );
      expect(routed).toBe(DiagCode.E_IO_UPSTREAM);
      await expect(bus.repair({ provider: "audit" })).rejects.toThrow("no view server");
      await expect(bus.peerRequest("audit", "health", {})).rejects.toThrow("no listening channel socket");
      await expect(bus.handle("server.register", { id: "audit", kind: "sink", views: ["x"] })).rejects.toThrow("must not register views");
      const tail = await bus.handle("log.tail", { after_seq: 0, limit: 1, mode: "state" }, { serverId: "audit" });
      expect(tail).toMatchObject({ entries: [] });
      const swapFrame = frameOf({ id: "swap", method: ["bundle", "swap"].join("."), params: { bundle_sha256: "a".repeat(64) } });
      expect(frameValue(await bus.handleFrame(swapFrame))).toMatchObject({ ok: false });
      await expect(bus.handle("outbox.claim", { resource_ids: ["r"], limit: 1 }, { serverId: "audit" })).rejects.toThrow("outbox:claim:r");
    } finally {
      await bus.stop();
      store.close();
    }
  }, 20_000);

  test("crash records last_exit_code and restarts stop at max_restart_attempts", async () => {
    const dir = makeDir();
    const script = [
      'import { appendFileSync } from "node:fs";',
      "appendFileSync(process.env.CAPCLI_SERVER_DATA_DIR + '/spawns', 'x\\n');",
      "process.exit(7);",
      "",
    ].join("\n");
    const binPath = writeSinkBin(dir, script);
    const store = openStore(dir);
    const bus = createKernelBus(store, {
      state_dir: dir,
      profile: "embedded",
      servers: [sinkConfig(binPath, { max_restart_attempts: 1 })],
    });
    try {
      await bus.start();
      await waitFor("restart exhausted", () => (bus.servers()[0]?.restart_attempts ?? 0) >= 2);
      await sleepMs(300);
      const entry = bus.servers()[0];
      expect(entry?.status).toBe("down");
      expect(entry?.last_exit_code).toBe(7);
      expect(typeof entry?.last_crash_at).toBe("number");
      const spawns = readFileSync(join(dir, "private", "servers", "audit", "spawns"), "utf8")
        .trim()
        .split("\n");
      expect(spawns.length).toBe(2);
      const health = await bus.health("audit");
      expect(health).toMatchObject({ status: "down", ok: false, last_exit_code: 7 });
      expect(typeof (health.status === "down" ? health.last_crash_at : undefined)).toBe("number");
    } finally {
      await bus.stop();
      store.close();
    }
  }, 20_000);

  test("symlink bin, bare npm bin, and sha mismatch reject boot", async () => {
    if (process.platform === "win32") return;
    const dir = makeDir();
    const binPath = writeSinkBin(dir, SINK_SCRIPT);
    const store = openStore(dir);
    try {
      const linkPath = join(dir, "audit-link.js");
      symlinkSync(binPath, linkPath);
      const symlinkBus = createKernelBus(store, {
        state_dir: dir,
        profile: "embedded",
        servers: [sinkConfig(binPath, { bin: linkPath })],
      });
      await expect(symlinkBus.start()).rejects.toThrow("regular non-symlink");
      await symlinkBus.stop();

      const bareBus = createKernelBus(store, {
        state_dir: dir,
        profile: "embedded",
        servers: [sinkConfig(binPath, { bin: "@capcli/ext-audit" })],
      });
      await expect(bareBus.start()).rejects.toThrow("bare package specifiers are rejected");
      await bareBus.stop();

      const shaBus = createKernelBus(store, {
        state_dir: dir,
        profile: "embedded",
        servers: [sinkConfig(binPath, { bin_sha256: "0".repeat(64) })],
      });
      await expect(shaBus.start()).rejects.toThrow("bin_sha256 mismatch");
      await shaBus.stop();
    } finally {
      store.close();
    }
  }, 20_000);

  test("supervisor resolves relative extension .js bin and projects sink health", async () => {
    const dir = makeDir();
    const binPath = writeSinkBin(dir, SINK_SCRIPT);
    const store = openStore(dir);
    const supervisor = await startServerSupervisor({
      state_dir: dir,
      workspace_dir: dir,
      profile: "embedded",
      servers: [sinkConfig(binPath)],
      spawn_defaults: false,
      store,
      commit_seq: () => 0,
    });
    try {
      await waitFor("supervisor sink projection", async () => (await supervisor.projections())[0]?.status === "degraded");
      const projections = await supervisor.projections();
      expect(projections[0]).toMatchObject({ id: "audit", quarantined_count: 2, degraded: true });
      const routed = await supervisor.query_route({ provider: "audit", view: "x", scope_key: "tenant", params: {} }).then(
        () => "NO_ERROR",
        (err: unknown) => (err instanceof CapcliDomainError ? err.diagnostic.code : "RAW"),
      );
      expect(routed).toBe(DiagCode.E_IO_UPSTREAM);
    } finally {
      await supervisor.stop();
      store.close();
    }
  }, 20_000);

  test("supervisor rejects symlinked extension bin component and bare npm bin", async () => {
    if (process.platform === "win32") return;
    const dir = makeDir();
    const realPath = join(dir, "real-entry.js");
    writeFileSync(realPath, SINK_SCRIPT);
    chmodSync(realPath, 0o755);
    const extDir = join(dir, "private", "extensions", "audit");
    mkdirSync(extDir, { recursive: true });
    symlinkSync(realPath, join(extDir, "entry.js"));
    const store = openStore(dir);
    try {
      const linked = await startServerSupervisor({
        state_dir: dir,
        workspace_dir: dir,
        profile: "embedded",
        servers: [sinkConfig(realPath)],
        spawn_defaults: false,
        store,
        commit_seq: () => 0,
      }).then(
        () => "NO_ERROR",
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
      expect(linked).toContain("symlink");
      const bare = await startServerSupervisor({
        state_dir: dir,
        workspace_dir: dir,
        profile: "embedded",
        servers: [sinkConfig(realPath, { bin: "@capcli/ext-audit" })],
        spawn_defaults: false,
        store,
        commit_seq: () => 0,
      }).then(
        () => "NO_ERROR",
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
      expect(bare).toContain("bare package specifiers are rejected");
    } finally {
      store.close();
    }
  }, 20_000);
});

describe("supervisor bin resolution rejections", () => {
  test("view without bin, missing bins, and missing bin_sha256 reject", async () => {
    const dir = makeDir();
    const binPath = writeSinkBin(dir, SINK_SCRIPT);
    const store = openStore(dir);
    const attempt = async (servers: readonly ServerConfig[]): Promise<string> =>
      startServerSupervisor({
        state_dir: dir,
        workspace_dir: dir,
        profile: "embedded",
        servers,
        spawn_defaults: false,
        store,
        commit_seq: () => 0,
      }).then(
        async (supervisor) => {
          await supervisor.stop();
          return "NO_ERROR";
        },
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
    try {
      expect(
        await attempt([{ id: "graph", kind: "view", data_dir: "private/servers/graph", read_after_write: false, max_restart_attempts: 1 }]),
      ).toContain("requires an external bin");
      expect(await attempt([sinkConfig(binPath, { bin: "private/extensions/audit/missing.js" })])).toContain("bin not found");
      expect(await attempt([sinkConfig(binPath, { bin: join(dir, "missing-entry.js") })])).toContain("bin not found");
      const noSha = sinkConfig(binPath);
      const { bin_sha256: _dropped, ...rest } = noSha;
      expect(await attempt([rest])).toContain("requires bin_sha256");
    } finally {
      store.close();
    }
  }, 20_000);
});

describe("log tail and view registration contracts", () => {
  test("log.tail validates outcomes, mode, and meta_tags; valid filters pass", async () => {
    const dir = makeDir();
    const store = openStore(dir);
    const bus = createKernelBus(store, { state_dir: dir, profile: "embedded", servers: [] });
    try {
      await expect(bus.handle("log.tail", { after_seq: 0, limit: 5, mode: "state", outcomes: ["bogus"] })).rejects.toThrow(
        "must be one of",
      );
      await expect(bus.handle("log.tail", { after_seq: 0, limit: 5, mode: "bogus" })).rejects.toThrow("must be one of: state, history");
      await expect(bus.handle("log.tail", { after_seq: 0, mode: "state" })).rejects.toThrow("limit");
      await expect(bus.handle("log.tail", { after_seq: 0, limit: 5, mode: "state", meta_tags: "x" })).rejects.toThrow(
        "meta_tags must be an object",
      );
      await expect(bus.handle("log.tail", { after_seq: 0, limit: 5, mode: "state", meta_tags: { role: ["node"] } })).rejects.toThrow(
        "meta_tags.role",
      );
      const ok = await bus.handle("log.tail", {
        after_seq: 0,
        limit: 5,
        mode: "history",
        outcomes: ["committed", "dlq"],
        cell_types: ["note"],
        scope_keys: ["tenant"],
        meta_tags: { indexed: true },
      });
      expect(ok).toMatchObject({ entries: [] });
      const snapshot = await bus.handle("log.snapshot", { mode: "state", cell_types: ["note"], meta_tags: { indexed: true } });
      expect(snapshot).toMatchObject({ entries: [] });
    } finally {
      store.close();
    }
  });

  test("bare view registration normalizes to registeredViewKeyCore for lookup", async () => {
    const dir = makeDir();
    const store = openStore(dir);
    const view: ServerConfig = {
      id: "graph",
      kind: "view",
      data_dir: "private/servers/graph",
      read_after_write: false,
      max_restart_attempts: 1,
    };
    const bus = createKernelBus(store, { state_dir: dir, profile: "embedded", servers: [view] });
    try {
      bus.registerEmbedded("graph", {
        "query.route": async () => ({
          items: [{ id: "n1" }],
          pagination: { has_more: false, next_cursor: null },
          read_epoch: 0,
          taint: "clean",
        }),
      });
      await bus.handle("server.register", { id: "graph", kind: "view", views: ["nodes"] });
      expect(bus.servers()[0]?.views).toEqual([registeredViewKeyCore("graph", "nodes")]);
      const routed = await bus.queryRoute({ provider: "graph", view: "nodes", scope_key: "tenant", params: {} });
      expect(routed.items).toEqual([{ id: "n1" }]);
    } finally {
      store.close();
    }
  });

  test("scratch supervisor seeds parseable config; write txn claims empty and re-seed is idempotent", async () => {
    const dir = makeDir();
    const claimViaSocket = async (token: string): Promise<unknown> => {
      const frame = frameOf({
        id: "claim1",
        method: "outbox.claim",
        token,
        params: { resource_ids: ["probe"], limit: 1 },
      });
      return frameValue(await ipcSocketRequest(busSocketPath(dir), frame, createIpcFrameCodec(), 2_000));
    };
    const first = await startServerSupervisor({
      state_dir: dir,
      workspace_dir: dir,
      profile: "embedded",
      servers: [],
      spawn_defaults: false,
      commit_seq: () => 0,
    });
    try {
      expect(await claimViaSocket(first.token)).toMatchObject({ id: "claim1", ok: true, result: { leases: [] } });
    } finally {
      await first.stop();
    }
    const second = await startServerSupervisor({
      state_dir: dir,
      workspace_dir: dir,
      profile: "embedded",
      servers: [],
      spawn_defaults: false,
      commit_seq: () => 0,
    });
    try {
      expect(await claimViaSocket(second.token)).toMatchObject({ id: "claim1", ok: true, result: { leases: [] } });
    } finally {
      await second.stop();
    }
  }, 20_000);
});
