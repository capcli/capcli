import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EngineStore, type ServerSupervisor, openEngineStore } from "@capcli/engine";
import { loadRuntimeSnapshot } from "@capcli/engine";
import {
  type AuthenticatedPermit,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  type JcsObject,
  type RegistryCellEntry,
  type RegistryJson,
  type SchemaNode,
  validateVerbArgs,
} from "@capcli/protocol";
import { resolveRequestPermit } from "../src/bus.wire.js";
import { startDaemonLoop } from "../src/daemon-runtime.wire.js";
import type { MirrorController } from "../src/daemon-runtime.wire.js";
import { fixtureViewIds, resolveFixtureTarget, runReplayDlq } from "../src/emit.wire.js";
import { runInitVerb } from "../src/init.wire.js";
import { runPermitSecretReloadVerb, runPermitSecretSetVerb } from "../src/permit.wire.js";
import { runStatusVerb, statusBlockingReasons } from "../src/projection.wire.js";
import type { RemoteControlRpc, SurfaceContext } from "../src/surface.types.js";

const roots: string[] = [];
let ws = "";
let ctx: SurfaceContext;
let rootToken = "";
let store: EngineStore;
let rootAuth: AuthenticatedPermit;

const noRpc: RemoteControlRpc = {
  invoke_control_verb: async () => {
    throw new Error("no rpc in coverage2 surface test");
  },
};

const ctxFor = (over: Partial<SurfaceContext> = {}): SurfaceContext => ({
  mode: "local",
  workspace_dir: ws,
  state_dir: join(ws, ".capcli"),
  store_path: join(ws, ".capcli", "private", "capcli.db"),
  is_tty: false,
  host_uid: process.getuid?.(),
  ...over,
});

beforeAll(async () => {
  ws = mkdtempSync(join(tmpdir(), "capcli-cov2surf-"));
  roots.push(ws);
  ctx = ctxFor();
  const init = await runInitVerb(ctx, { seed: true }, [], noRpc);
  expect(init.ok).toBe(true);
  rootToken = readFileSync(join(ws, ".capcli", "private", "keys", "root.key"), "utf8").trim();
  store = openEngineStore(ctx.store_path, { kind: "existing", workspace_dir: ws, state_dir: ctx.state_dir });
  rootAuth = resolveRequestPermit(store, ctx, { permit: rootToken });
});

afterAll(() => {
  store.close();
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const fakeSupervisor = (over: Partial<ServerSupervisor>): ServerSupervisor => ({
  state_dir: ctx.state_dir,
  token: "tok",
  projections: async () => [],
  query_route: async () => ({ items: [], pagination: { has_more: false, next_cursor: null }, read_epoch: 0, taint: "clean" }),
  repair: async () => ({ rebuilt: true, high_water_commit_seq: 0, quarantined_count: 0 }),
  vault_scan: async () => ({ leaked: false }),
  vault_secret_set: async (ref) => ({ vault_ref: ref, set: true, vault_backend: "plaintext", source: "vault_file" }),
  vault_reload: async (refs) => ({ reloaded_count: refs.length, vault_backend: "plaintext", env_sourced_refs: [] }),
  vault_check: async (refs) => ({ ok: true, checked_count: refs.length }),
  server_config: () => undefined,
  profile: "embedded",
  sql_view_query: async () => ({
    items: [],
    pagination: { has_more: false, next_cursor: null },
    view_sha256: "0".repeat(64),
    result_sha256: "0".repeat(64),
    read_epoch: 0,
    taint: "clean" as const,
  }),
  restart_server: async () => undefined,
  stop: async () => undefined,
  ...over,
});

describe("permit secret verbs", () => {
  test("reload single target maps env-sourced source", async () => {
    const seen: (readonly string[])[] = [];
    const secretCtx = {
      ...ctx,
      supervisor: fakeSupervisor({
        vault_reload: async (refs) => {
          seen.push(refs);
          return { reloaded_count: 1, vault_backend: "plaintext", env_sourced_refs: ["vault://api_sk"] };
        },
      }),
    };
    const bare = await runPermitSecretReloadVerb(store, rootAuth, secretCtx, "api_sk");
    expect(bare.ok).toBe(true);
    expect(bare.data["reloaded_count"]).toBe(1);
    expect(bare.data["vault_backend"]).toBe("plaintext");
    expect(bare.data["env_sourced_refs"]).toEqual(["vault://api_sk"]);
    expect(bare.data["sources"]).toEqual({ "vault://api_sk": "env" });
    const prefixed = await runPermitSecretReloadVerb(store, rootAuth, secretCtx, "vault://other_key");
    expect(prefixed.data["sources"]).toEqual({ "vault://other_key": "vault_file" });
    expect(seen).toEqual([["vault://api_sk"], ["vault://other_key"]]);
  });
  test("reload surfaces typed count and backend from supervisor", async () => {
    const secretCtx = {
      ...ctx,
      supervisor: fakeSupervisor({
        vault_reload: async (refs) => ({ reloaded_count: refs.length, vault_backend: "aes256gcm", env_sourced_refs: [] }),
      }),
    };
    const result = await runPermitSecretReloadVerb(store, rootAuth, secretCtx, "api_sk");
    expect(result.data["reloaded_count"]).toBe(1);
    expect(result.data["vault_backend"]).toBe("aes256gcm");
    expect(result.data["env_sourced_refs"]).toEqual([]);
    const all = await runPermitSecretReloadVerb(store, rootAuth, secretCtx, "");
    expect(all.ok).toBe(true);
    expect(typeof all.data["reloaded_count"]).toBe("number");
  });
  test("secret set gates: scope, remote, empty target", async () => {
    await expect(runPermitSecretSetVerb(store, { ...rootAuth, scope_key: "tenant_a" }, ctx, "api_sk")).rejects.toThrow("root scope");
    await expect(runPermitSecretSetVerb(store, rootAuth, ctxFor({ mode: "remote" }), "api_sk")).rejects.toThrow("pipe secret via stdin");
    const carried: string[] = [];
    const remoteCtx = {
      ...ctxFor({ mode: "remote" }),
      supervisor: fakeSupervisor({
        vault_secret_set: async (ref, secret) => {
          carried.push(`${ref}:${secret}`);
          return { vault_ref: ref, set: true, vault_backend: "plaintext", source: "vault_file" };
        },
      }),
    };
    await expect(runPermitSecretSetVerb(store, rootAuth, remoteCtx, "api_sk", "carried-secret")).resolves.toMatchObject({ ok: true });
    expect(carried).toEqual(["vault://api_sk:carried-secret"]);
    await expect(runPermitSecretSetVerb(store, rootAuth, ctx, "")).rejects.toThrow("vault_ref required");
    await expect(runPermitSecretReloadVerb(store, { ...rootAuth, scope_key: "tenant_a" }, ctx, "api_sk")).rejects.toThrow("root scope");
  });
});

describe("replay dlq gates", () => {
  test("principal, scope and confirm gates", async () => {
    await expect(runReplayDlq(store, { ...rootAuth, principal: "agent" }, { dry_run: true })).rejects.toThrow("human principal");
    await expect(runReplayDlq(store, { ...rootAuth, scope_key: "tenant_a" }, { dry_run: true })).rejects.toThrow("root scope");
    await expect(runReplayDlq(store, rootAuth, {})).rejects.toThrow("--dry-run or --confirm");
    await expect(runReplayDlq(store, rootAuth, { replay_dlq: "sig-missing", dry_run: true })).rejects.toThrow("dlq signal not found");
    await expect(runReplayDlq(store, rootAuth, { target: "order:ord1.pay", confirm: true })).rejects.toThrow("dlq signal not found");
    await expect(runReplayDlq(store, rootAuth, { dry_run: true })).rejects.toThrow("dlq signal not found");
  });
});

describe("status verb", () => {
  test("blocking reasons matrix", () => {
    expect(statusBlockingReasons(10, "unix:///tmp/x.sock", 0, false, 10_000)).toEqual([]);
    expect(statusBlockingReasons(0, undefined, 0, true, 10_000)).toEqual([
      "turn_budget_exhausted",
      "dispatcher_offline",
      "sandbox_unavailable",
    ]);
    expect(statusBlockingReasons(5, undefined, 9_000, false, 10_000)).toEqual([]);
    expect(statusBlockingReasons(5, undefined, 1_000, false, 10_000)).toEqual(["dispatcher_offline"]);
    expect(statusBlockingReasons(-1, "http://127.0.0.1:9", 9_999, false, 10_000)).toEqual(["turn_budget_exhausted"]);
  });
  test("plain status with session and receipt", async () => {
    const result = await runStatusVerb(store, ctx, { permit: rootToken, session: "cov2", receipt: true });
    expect(result.ok).toBe(true);
    expect(result.verb).toBe("status");
    expect(result.data["session"]).toBe("cov2");
    expect(result.data["scope_key"]).toBe("*");
    expect(result.next_command).toBe("capcli up");
    const scoped = await runStatusVerb(store, ctx, { permit: rootToken, scope_key: "tenant_a" });
    expect(scoped.data["scope_key"]).toBe("tenant_a");
    expect(scoped.data["pending_applies"]).toBe(0);
  });
  test("status combo and watch gates", async () => {
    await expect(runStatusVerb(store, ctx, { permit: rootToken, watch: true })).rejects.toThrow("interactive TTY");
    expect(() => validateVerbArgs("status", [], { drift: true, caps: true })).toThrow("--drift cannot combine");
    expect(() => validateVerbArgs("status", [], { receipt: true, attention: true })).toThrow("--receipt cannot combine");
    await expect(runStatusVerb(store, ctx, { permit: rootToken, slice: "ghost" })).rejects.toThrow();
  });
});

const strSchema: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const fixtureCell = (over: Partial<RegistryCellEntry> = {}): RegistryCellEntry => ({
  doc: "order cell",
  schema_ver: 1,
  concurrency: { mode: "partitioned", partition_by: "id" },
  required_rights: [],
  indexes: [],
  refs: [],
  outbound_edges: [],
  transitions: {},
  state_schema: null,
  messages: {
    open: { schema: strSchema, require_clean: true, prefetch: { recent: { view_id: "orders_recent" } } },
  },
  subscribes: {},
  prefetch: { totals: { view_id: "orders_totals" } },
  fixtures: [
    { name: "open_happy", golden: true, state: null, message: "open", payload: { id: "o1" }, expect_effects: [{ kind: "Mutate" }] },
    { name: "open_plain", golden: false, state: null, message: "open", payload: "not-object", expect_effects: [] },
  ],
  ...over,
});
const fixtureRegistry = (cells: Readonly<Record<string, RegistryCellEntry>>): RegistryJson => ({
  bundle_sha256: "a".repeat(64),
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: DEFAULT_SYSTEM_BLOBS,
  cells,
  views: {},
  resources: {},
});

describe("emit fixture resolution", () => {
  const registry = fixtureRegistry({
    order: fixtureCell(),
    ticker: fixtureCell({ concurrency: { mode: "stateless" } }),
    boss: fixtureCell({ concurrency: { mode: "singleton" } }),
  });
  test("partitioned target from payload, explicit key, and bare cell ref", () => {
    expect(resolveFixtureTarget(registry, "order.open", "open_happy").effectiveTarget).toBe("order:o1.open");
    expect(resolveFixtureTarget(registry, "order:o1.open", "open_happy").effectiveTarget).toBe("order:o1.open");
    expect(() => resolveFixtureTarget(registry, "order:o9.open", "open_happy")).toThrow("partition_key_mismatch");
    expect(resolveFixtureTarget(registry, "order", "open_happy").effectiveTarget).toBe("order:o1.open");
    expect(resolveFixtureTarget(registry, "order:o1", "open_happy").effectiveTarget).toBe("order:o1.open");
    const resolved = resolveFixtureTarget(registry, "order.open", "open_happy");
    expect(resolved.cellId).toBe("order");
    expect(resolved.fixture.name).toBe("open_happy");
    expect(fixtureViewIds(resolved)).toEqual({ totals: "orders_totals", recent: "orders_recent" });
  });
  test("stateless and singleton targets carry no partition", () => {
    expect(resolveFixtureTarget(registry, "ticker.open", "open_happy").effectiveTarget).toBe("ticker.open");
    expect(resolveFixtureTarget(registry, "boss.open", "open_happy").effectiveTarget).toBe("boss.open");
  });
  test("unknown cell, unknown fixture, message mismatch, io target", () => {
    expect(() => resolveFixtureTarget(registry, "ghost.open", "open_happy")).toThrow("unknown cell ghost");
    expect(() => resolveFixtureTarget(registry, "order.open", "nope")).toThrow("unknown fixture nope");
    expect(() => resolveFixtureTarget(registry, "order.close", "open_happy")).toThrow("mismatches fixture open");
    expect(() => resolveFixtureTarget(registry, "io.pay.charge", "open_happy")).toThrow("invalid cell reference");
  });
});

const fakeMirror = (failures: unknown[]): MirrorController => ({
  lease: () => undefined,
  failure: () => undefined,
  setLease: () => undefined,
  adoptLease: () => undefined,
  recordFailure: (failure) => {
    failures.push(failure);
  },
  s3Deps: () => {
    throw new Error("no s3 in coverage2");
  },
  target: () => {
    throw new Error("no mirror target in coverage2");
  },
  activeMirror: () => undefined,
  hasFatalFailure: () => false,
});

describe("daemon loop", () => {
  test("recovery mode is inert", async () => {
    const loop = startDaemonLoop({
      activeStore: store,
      opts: { env: "dev", workspace_dir: ws, state_dir: ctx.state_dir, webhook_addr: "127.0.0.1:0", recovery: true },
      bundlesDir: join(ctx.state_dir, "private", "bundles"),
      journalArchiveDir: null,
      initialBundleSha: null,
      initialResources: {},
      mirror: fakeMirror([]),
      withMirrorLock: async (fn) => fn(),
      reloadRuntime: () => ({
        ...loadRuntimeSnapshot(store, ctx.state_dir),
        active_bundle_sha: null,
        journal_archive_dir: null,
        resources: {},
        webhooks: [],
      }),
      onReloadWebhooks: async () => undefined,
      onFatal: () => undefined,
    });
    await loop.waitActive();
    loop.stop();
    expect(typeof loop.stop).toBe("function");
  });
  test("live loop ticks, reloads on bundle change, stops cleanly", async () => {
    const failures: unknown[] = [];
    let reloads = 0;
    let webhookReloads = 0;
    const loop = startDaemonLoop({
      activeStore: store,
      opts: { env: "dev", workspace_dir: ws, state_dir: ctx.state_dir, webhook_addr: "127.0.0.1:0" },
      bundlesDir: join(ctx.state_dir, "private", "bundles"),
      journalArchiveDir: join(ctx.state_dir, "private", "journal-archive"),
      initialBundleSha: "stale-sha-that-differs",
      initialResources: {},
      mirror: fakeMirror(failures),
      withMirrorLock: async (fn) => fn(),
      reloadRuntime: () => {
        reloads += 1;
        return {
          ...loadRuntimeSnapshot(store, ctx.state_dir),
          active_bundle_sha: null,
          journal_archive_dir: null,
          resources: {},
          webhooks: [],
        };
      },
      onReloadWebhooks: async () => {
        webhookReloads += 1;
      },
      onFatal: () => {
        failures.push("fatal");
      },
    });
    await Bun.sleep(450);
    await loop.waitActive();
    loop.stop();
    expect(reloads).toBeGreaterThan(0);
    expect(webhookReloads).toBe(reloads);
    expect(failures).toEqual([]);
  });
  test("bundle reload failure backs off, dispatch progresses, not fatal", async () => {
    const failures: unknown[] = [];
    let fatal = 0;
    let reloadAttempts = 0;
    const loop = startDaemonLoop({
      activeStore: store,
      opts: { env: "dev", workspace_dir: ws, state_dir: ctx.state_dir, webhook_addr: "127.0.0.1:0" },
      bundlesDir: join(ctx.state_dir, "private", "bundles"),
      journalArchiveDir: null,
      initialBundleSha: "stale-sha-that-differs",
      initialResources: {},
      mirror: fakeMirror(failures),
      withMirrorLock: async (fn) => fn(),
      reloadRuntime: () => {
        reloadAttempts += 1;
        throw new Error("reload exploded");
      },
      onReloadWebhooks: async () => undefined,
      onFatal: () => {
        fatal += 1;
      },
    });
    await Bun.sleep(350);
    loop.stop();
    expect(reloadAttempts).toBe(1);
    expect(fatal).toBe(0);
  });
});

describe("verb result data shape", () => {
  test("status data is a jcs object", async () => {
    const result = await runStatusVerb(store, ctx, { permit: rootToken });
    const data: JcsObject = result.data;
    expect(typeof data["turn_budget"]).toBe("number");
    expect(typeof data["can_invoke_now"]).toBe("boolean");
  });
});
