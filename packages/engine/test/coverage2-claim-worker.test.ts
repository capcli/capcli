import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  type ResolvedViewSpec,
  type TurnInputEnvelope,
  type TurnViewData,
  type ViewEnvelope,
  canonicalizeJcs,
} from "@capcli/protocol";
import type { RegistryJson } from "@capcli/protocol";
import {
  claimDispatchBatch,
  executeTurnPrefetches,
  redactPrefetchedViews,
  resolveFenceViewSha,
  resolveViewDefFromBundle,
} from "../src/dispatch-claim.wire.js";
import type { EngineExecDeps, SqlViewQueryFn, SqlViewQueryInput } from "../src/driver.types.js";
import { grantPermit } from "../src/permit.wire.js";
import { openEngineStore } from "../src/store-boot.wire.js";
import { withReadonlyViewDb, withStoreDb } from "../src/store-txn.wire.js";
import { initRuntimeMeta } from "../src/store.wire.js";
import { cellWorkerPath, runColdCellWorker, spawnPreparedWorker, upcastFixtureInput } from "../src/worker.wire.js";

const makeDir = (): string => mkdtempSync(join(tmpdir(), "capcli-cov2cw-"));
const cleanup = (dir: string): void => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
};

const viewEntry = (id: string, over: Partial<ResolvedViewSpec> = {}): ResolvedViewSpec => ({
  id,
  sql: "SELECT id FROM cells",
  key_col: "id",
  optional_params: [],
  columns: [],
  fence_cols: [],
  volatile_cols: [],
  secret_cols: [],
  root_only: false,
  ...over,
});

const embeddedDeps = (sqlViewQuery: SqlViewQueryFn): EngineExecDeps => ({
  mode: "embedded",
  mirror: null,
  vaultScan: null,
  sqlViewQuery,
  requireVaultScan: false,
});
const NO_SQL_DEPS: EngineExecDeps = {
  mode: "governance_snapshot",
  mirror: null,
  vaultScan: null,
  sqlViewQuery: null,
  requireVaultScan: false,
};

const envelope = (items: ViewEnvelope["items"]): ViewEnvelope => ({
  items,
  pagination: { has_more: false, next_cursor: null },
  result_sha256: "f".repeat(64),
  view_sha256: "e".repeat(64),
  read_epoch: 1,
  taint: "clean",
});

const registryWithViews = (views: RegistryJson["views"]): RegistryJson => ({
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: DEFAULT_SYSTEM_BLOBS,
  bundle_sha256: "a".repeat(64),
  cells: {},
  views,
  resources: {},
  external_views: {},
});

describe("dispatch claim prefetches", () => {
  test("executeTurnPrefetches collects entries keyed by slot", async () => {
    const seen: SqlViewQueryInput[] = [];
    const deps = embeddedDeps(async (input) => {
      seen.push(input);
      return envelope([{ id: "r1", total: 3 }]);
    });
    const out = await executeTurnPrefetches(
      deps,
      "tenant",
      [
        { slot: "recent", def: viewEntry("orders"), params: { limit: 5 } },
        { slot: "totals", def: viewEntry("sums"), params: {} },
      ],
      100_000,
    );
    expect(Object.keys(out).sort()).toEqual(["recent", "totals"]);
    expect(out["recent"]?.view_id).toBe("orders");
    expect(out["recent"]?.items).toEqual([{ id: "r1", total: 3 }]);
    expect(out["recent"]?.params).toEqual({ limit: 5 });
    expect(seen.length).toBe(2);
    expect(seen[0]?.scope_key).toBe("tenant");
    expect(await executeTurnPrefetches(deps, "tenant", [], 10)).toEqual({});
  });
  test("prefetch overflow and missing sql view handle fail typed", async () => {
    const deps = embeddedDeps(async () => envelope([{ blob: "x".repeat(500) }]));
    await expect(executeTurnPrefetches(deps, "tenant", [{ slot: "big", def: viewEntry("orders"), params: {} }], 64)).rejects.toThrow(
      "prefetch exceeded 64 bytes",
    );
    await expect(executeTurnPrefetches(NO_SQL_DEPS, "tenant", [{ slot: "x", def: viewEntry("orders"), params: {} }], 1000)).rejects.toThrow(
      "sql-view-server handle not wired",
    );
  });
  test("redactPrefetchedViews strips secret cols, tolerates null registry", () => {
    const prefetched: Readonly<Record<string, TurnViewData>> = {
      recent: {
        items: [{ id: "r1", secret_note: "hidden", total: 3 }],
        result_sha256: "f".repeat(64),
        view_id: "orders",
        params: {},
      },
      other: { items: [{ id: "x", secret_note: "kept" }], result_sha256: "e".repeat(64), view_id: "unknown", params: {} },
    };
    const registry = registryWithViews({
      orders: {
        key_col: "id",
        optional_params: [],
        columns: [],
        fence_cols: [],
        volatile_cols: [],
        secret_cols: ["secret_note"],
        root_only: false,
      },
    });
    const redacted = redactPrefetchedViews(prefetched, registry);
    expect(redacted).not.toContain("hidden");
    expect(redacted).toContain("kept");
    expect(redacted).toContain("r1");
    expect(redactPrefetchedViews(prefetched, null)).toContain("hidden");
    expect(redactPrefetchedViews({}, registry)).toBe("{}");
  });
});

describe("fence view resolution", () => {
  const bundleWithView = (dir: string): string => {
    const bundleDir = join(dir, "bundle");
    mkdirSync(join(bundleDir, "views"), { recursive: true });
    writeFileSync(join(bundleDir, "views", "orders.sql"), "SELECT id, total FROM cells ORDER BY id");
    writeFileSync(join(bundleDir, "views", "empty.sql"), "");
    return bundleDir;
  };
  test("resolveFenceViewSha plain, windowed projection, and errors", async () => {
    const dir = makeDir();
    try {
      const bundleDir = bundleWithView(dir);
      const registry = registryWithViews({
        orders: {
          key_col: "id",
          optional_params: [],
          columns: [],
          fence_cols: [],
          volatile_cols: ["ts"],
          secret_cols: [],
          root_only: false,
        },
      });
      const seen: SqlViewQueryInput[] = [];
      const deps = embeddedDeps(async (input) => {
        seen.push(input);
        return envelope([
          { id: "a", total: 1, ts: 111 },
          { id: "b", total: 2, ts: 222 },
        ]);
      });
      const plain = await resolveFenceViewSha(
        deps,
        bundleDir,
        { view_id: "orders", params: {}, expected_result_sha256: "x" },
        "tenant",
        registry,
      );
      expect(plain).toBe("f".repeat(64));
      const windowed = await resolveFenceViewSha(
        deps,
        bundleDir,
        {
          view_id: "orders",
          params: { scope: "tenant" },
          expected_result_sha256: "x",
          window: { after_key: "a", cut_key: "z", fields: ["id", "total"] },
        },
        "tenant",
        registry,
      );
      expect(windowed.length).toBe(64);
      expect(windowed).not.toBe(plain);
      expect(seen[1]?.after_key).toBe("a");
      expect(seen[1]?.cut_key).toBe("z");
      const emptyFields = await resolveFenceViewSha(
        deps,
        bundleDir,
        { view_id: "orders", params: {}, expected_result_sha256: "x", window: { fields: [] } },
        "tenant",
        registry,
      );
      expect(emptyFields).toBe(plain);
      await expect(
        resolveFenceViewSha(deps, bundleDir, { view_id: "missing", params: {}, expected_result_sha256: "x" }, "tenant", registry),
      ).rejects.toThrow("no sql resolvable");
      await expect(
        resolveFenceViewSha(deps, bundleDir, { view_id: "empty", params: {}, expected_result_sha256: "x" }, "tenant", registry),
      ).rejects.toThrow("no sql resolvable");
      await expect(
        resolveFenceViewSha(deps, bundleDir, { view_id: "orders", params: {}, expected_result_sha256: "x" }, "tenant", null),
      ).rejects.toThrow("unknown fence view");
      await expect(
        resolveFenceViewSha(NO_SQL_DEPS, bundleDir, { view_id: "orders", params: {}, expected_result_sha256: "x" }, "tenant", registry),
      ).rejects.toThrow("not wired");
    } finally {
      cleanup(dir);
    }
  });
  test("resolveViewDefFromBundle variants", () => {
    const dir = makeDir();
    try {
      const bundleDir = bundleWithView(dir);
      const registry = registryWithViews({
        orders: { key_col: "id", optional_params: [], columns: [], fence_cols: [], volatile_cols: [], secret_cols: [], root_only: false },
      });
      const resolve = resolveViewDefFromBundle(bundleDir, registry);
      expect(resolve("orders")?.id).toBe("orders");
      expect(resolve("orders")?.sql).toContain("SELECT id");
      expect(resolve("missing")).toBeNull();
      expect(resolve("empty")).toBeNull();
      expect(resolveViewDefFromBundle(bundleDir, null)("orders")).toBeNull();
    } finally {
      cleanup(dir);
    }
  });
});

describe("claimDispatchBatch", () => {
  test("claims queued signals under lease", () => {
    const dir = makeDir();
    const store = openEngineStore(join(dir, "private", "capcli.db"), { kind: "bootstrap" });
    try {
      initRuntimeMeta(
        store,
        "inst_cov2claim",
        JSON.stringify({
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
        }),
      );
      const registryJson = canonicalizeJcs({
        bundle_sha256: "a".repeat(64),
        limits: DEFAULT_SYSTEM_LIMITS,
        blobs: DEFAULT_SYSTEM_BLOBS,
        cells: {
          order: {
            doc: "order cell",
            schema_ver: 1,
            concurrency: { mode: "singleton" },
            required_rights: [],
            indexes: [],
            refs: [],
            outbound_edges: [],
            transitions: {},
            state_schema: null,
            messages: {
              create: {
                schema: { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} },
                require_clean: false,
              },
            },
            subscribes: {},
            prefetch: {},
            fixtures: [],
          },
        },
        views: {},
        resources: {},
      });
      withStoreDb(store, "rw", (db) => {
        db.run(
          "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', 1000)",
          ["a".repeat(64), registryJson],
        );
        db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", ["a".repeat(64)]);
      });
      const grant = grantPermit(store, {
        root_id: "root",
        principal: "human",
        taint: "clean",
        scope_key: "tenant",
        rights: ["*"],
        turn_budget: 10,
      });
      withStoreDb(store, "rw", (db) => {
        for (const id of ["sig_a", "sig_b"]) {
          db.run(
            `INSERT INTO signals (id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, cancel_key,
              deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json, partition_key)
             VALUES (?, 'order.create', NULL, '{}', ?, ?, 'tenant', ?, NULL, NULL, 1000, ?, 'WORK', 1, NULL, 'clean', 0, NULL, 'queued', NULL, NULL)`,
            [id, grant.permit_id, grant.permit_id, `corr_${id}`, `idem_${id}`],
          );
        }
      });
      const claimed = claimDispatchBatch(store, 2000, DEFAULT_SYSTEM_LIMITS, 1);
      const afterFirst = withReadonlyViewDb(store, (db) => [
        ...db.all<{ id: string; status: string }>("SELECT id, status FROM signals ORDER BY id"),
      ]);
      expect(afterFirst).toEqual([
        { id: "sig_a", status: "leased" },
        { id: "sig_b", status: "queued" },
      ]);
      expect(claimed.length).toBe(1);
      expect(claimed[0]?.status).toBe("leased");
      expect(claimDispatchBatch(store, 2000, DEFAULT_SYSTEM_LIMITS).length).toBe(0);
      withStoreDb(store, "rw", (db) => {
        db.run("UPDATE signals SET status = 'committed', leased_until = NULL WHERE id = 'sig_a'");
      });
      const rest = claimDispatchBatch(store, 2000, DEFAULT_SYSTEM_LIMITS);
      expect(rest.length).toBe(1);
      expect(rest[0]?.id).toBe("sig_b");
    } finally {
      store.close();
      cleanup(dir);
    }
  });
});

const turnInput = (payload: TurnInputEnvelope["payload"] = {}): TurnInputEnvelope => ({
  state: null,
  message: "create",
  payload,
  prefetched_views: {},
  ctx: {
    ts: 1000,
    scope_key: "tenant",
    taint: "clean",
    corr_id: "corr1",
    epoch: 1,
    partition_key: "_singleton",
    permit_id: "permit1",
    signal_id: "sig1",
  },
});

const writeWorker = (dir: string, name: string, body: string): string => {
  const file = join(dir, name);
  writeFileSync(file, body);
  return file;
};

const ECHO_WORKER = `
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
process.stdout.write(JSON.stringify({ effects: [{ kind: "Mutate", mode: "set", next_state: input.payload }], logs: ["ok"] }));
`;

describe("cold cell worker", () => {
  test("echo worker roundtrip and cellWorkerPath validation", async () => {
    const dir = makeDir();
    try {
      expect(cellWorkerPath("/bundle", "order")).toBe("/bundle/cells/order.js");
      expect(() => cellWorkerPath("/bundle", "../escape")).toThrow();
      const file = writeWorker(dir, "echo.js", ECHO_WORKER);
      const out = await runColdCellWorker({
        workerFile: file,
        input: turnInput({ total: 4 }),
        timeoutMs: 10_000,
        maxEgressBytes: 100_000,
        opts: { sandbox: "cooperative", env: "dev" },
      });
      expect(out.effects).toEqual([{ kind: "Mutate", mode: "set", next_state: { total: 4 } }]);
      expect(out.logs).toEqual(["ok"]);
    } finally {
      cleanup(dir);
    }
  });
  test("missing worker, crash exit, timeout, stdout overflow", async () => {
    const dir = makeDir();
    try {
      await expect(
        runColdCellWorker({ workerFile: join(dir, "nope.js"), input: turnInput(), timeoutMs: 5_000, maxEgressBytes: 100_000 }),
      ).rejects.toThrow("missing worker");
      const crash = writeWorker(dir, "crash.js", "console.error('worker exploded'); process.exit(3);");
      await expect(runColdCellWorker({ workerFile: crash, input: turnInput(), timeoutMs: 5_000, maxEgressBytes: 100_000 })).rejects.toThrow(
        "worker exploded",
      );
      const silentCrash = writeWorker(dir, "silent.js", "process.exit(7);");
      await expect(
        runColdCellWorker({ workerFile: silentCrash, input: turnInput(), timeoutMs: 5_000, maxEgressBytes: 100_000 }),
      ).rejects.toThrow("worker exit 7");
      const slow = writeWorker(dir, "slow.js", "await Bun.sleep(5000); process.stdout.write('{}');");
      await expect(runColdCellWorker({ workerFile: slow, input: turnInput(), timeoutMs: 200, maxEgressBytes: 100_000 })).rejects.toThrow(
        "worker exceeded 200ms",
      );
      const loud = writeWorker(dir, "loud.js", "process.stdout.write('x'.repeat(5000));");
      await expect(runColdCellWorker({ workerFile: loud, input: turnInput(), timeoutMs: 5_000, maxEgressBytes: 1000 })).rejects.toThrow(
        "worker stdout exceeded 1000 bytes",
      );
    } finally {
      cleanup(dir);
    }
  });
  test("vault scan leak on input, output and stderr", async () => {
    const dir = makeDir();
    try {
      const file = writeWorker(dir, "echo.js", ECHO_WORKER);
      const scan = async (text: string) => ({
        leaked: text.includes("marker-secret"),
        redacted: "[cleaned]",
        confidence: "high" as const,
        kind: "raw",
      });
      await expect(
        runColdCellWorker({
          workerFile: file,
          input: turnInput({ note: "marker-secret" }),
          timeoutMs: 5_000,
          maxEgressBytes: 100_000,
          vaultScan: scan,
        }),
      ).rejects.toThrow("vault secret detected in payload");
      const leakyOut = writeWorker(dir, "leaky.js", "process.stdout.write(JSON.stringify({ effects: [], logs: ['marker-secret'] }));");
      await expect(
        runColdCellWorker({ workerFile: leakyOut, input: turnInput(), timeoutMs: 5_000, maxEgressBytes: 100_000, vaultScan: scan }),
      ).rejects.toThrow("vault secret detected in payload");
      const leakyErr = writeWorker(dir, "leaky-err.js", "console.error('marker-secret'); process.exit(1);");
      await expect(
        runColdCellWorker({ workerFile: leakyErr, input: turnInput(), timeoutMs: 5_000, maxEgressBytes: 100_000, vaultScan: scan }),
      ).rejects.toThrow("vault secret detected in worker stderr");
      const clean = await runColdCellWorker({
        workerFile: file,
        input: turnInput({ total: 1 }),
        timeoutMs: 5_000,
        maxEgressBytes: 100_000,
        vaultScan: scan,
      });
      expect(clean.logs).toEqual(["ok"]);
    } finally {
      cleanup(dir);
    }
  });
  test("spawnPreparedWorker propagates prepare failures", async () => {
    const dir = makeDir();
    try {
      const file = writeWorker(dir, "echo.js", ECHO_WORKER);
      await expect(
        spawnPreparedWorker(
          { workerFile: file, mode: "turn", encoded: "{}", timeoutMs: 1_000, maxEgressBytes: 1000, opts: {} },
          async () => {
            throw new Error("sandbox unavailable here");
          },
        ),
      ).rejects.toThrow("sandbox unavailable here");
    } finally {
      cleanup(dir);
    }
  });
});

const UPCAST_WORKER = `
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const value = typeof input.value === "object" && input.value !== null ? { ...input.value, upgraded: input.to_ver } : input.value;
process.stdout.write(JSON.stringify({ value }));
`;

describe("upcast fixture input", () => {
  test("same version passes through without spawning", async () => {
    const out = await upcastFixtureInput({
      workerFile: "/nonexistent/worker.js",
      fromVer: 2,
      toVer: 2,
      message: "create",
      state: { total: 1 },
      payload: { total: 2 },
      timeoutMs: 1_000,
    });
    expect(out).toEqual({ state: { total: 1 }, payload: { total: 2 } });
  });
  test("older version upcasts state and payload; null state stays null", async () => {
    const dir = makeDir();
    try {
      const file = writeWorker(dir, "upcast.js", UPCAST_WORKER);
      const out = await upcastFixtureInput({
        workerFile: file,
        fromVer: 1,
        toVer: 3,
        message: "create",
        state: { total: 1 },
        payload: { total: 2 },
        timeoutMs: 10_000,
        opts: { sandbox: "cooperative", env: "dev" },
      });
      expect(out.state).toEqual({ total: 1, upgraded: 3 });
      expect(out.payload).toEqual({ total: 2, upgraded: 3 });
      const nullState = await upcastFixtureInput({
        workerFile: file,
        fromVer: 1,
        toVer: 2,
        message: "create",
        state: null,
        payload: { total: 5 },
        timeoutMs: 10_000,
        opts: { sandbox: "cooperative", env: "dev" },
      });
      expect(nullState.state).toBeNull();
      expect(nullState.payload).toEqual({ total: 5, upgraded: 2 });
    } finally {
      cleanup(dir);
    }
  });
});
