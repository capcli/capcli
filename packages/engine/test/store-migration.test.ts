import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, DiagCode, canonicalizeJcs } from "@capcli/protocol";
import { openSqlitePair } from "@capcli/runtime";
import { restoreFromSnapshot } from "../src/backup-snapshot.wire.js";
import { deleteArchivedJournalRows } from "../src/journal.repo.js";
import { claimNextSignals } from "../src/signal-lifecycle.wire.js";
import { createEngineCaches, openEngineStore } from "../src/store-boot.wire.js";
import { applyMigrationStep } from "../src/store-meta.repo.js";
import { buildCoreSchemaDdlCore, buildJournalIndexDdlCore } from "../src/store-schema.core.js";
import { withEngineDb } from "../src/store-txn.core.js";
import type { EngineStore } from "../src/store.types.js";
import { initRuntimeMeta } from "../src/store.wire.js";
import { runColdCellWorker } from "../src/worker.wire.js";

// Raw pair without boot/migration, for exercising applyMigrationStep directly.
const openRawStore = (dbPath: string): EngineStore => {
  const session = openSqlitePair(dbPath);
  return {
    dbPath,
    session,
    caches: createEngineCaches(),
    close: () => session.close(),
  };
};

const tmpRoots: string[] = [];
const makeDir = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `capcli-mig-${label}-`));
  tmpRoots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const CONFIG_JSON = JSON.stringify({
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
const SHA64 = "b".repeat(64);

const registryJson = (): string =>
  canonicalizeJcs({
    bundle_sha256: SHA64,
    limits: DEFAULT_SYSTEM_LIMITS,
    blobs: DEFAULT_SYSTEM_BLOBS,
    cells: {
      order: {
        schema_ver: 1,
        concurrency: { mode: "partitioned", partition_by: "order_id" },
        required_rights: [],
        state_schema: null,
        transitions: {},
        messages: {},
        subscribes: {},
        prefetch: {},
      },
      solo: {
        schema_ver: 1,
        concurrency: { mode: "singleton" },
        required_rights: [],
        state_schema: null,
        transitions: {},
        messages: {},
        subscribes: {},
        prefetch: {},
      },
    },
    views: {},
    resources: {},
  });

const errorCodeOf = (fn: () => void): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof CapcliDomainError) return err.diagnostic.code;
    return err instanceof Error ? err.message : "non-error throw";
  }
  return "no-throw";
};

const fileHash = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

const seedRegistry = (db: Database): void => {
  db.run(
    "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', 1000)",
    [SHA64, registryJson()],
  );
  db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [SHA64]);
};

const insertSignal = (db: Database, id: string, target: string, targetCell: string | null, payload: string): void => {
  db.run(
    "INSERT INTO signals (id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, deliver_at, idempotency_key, priority, schema_ver, taint, status) VALUES (?, ?, ?, ?, 'p1', 'p1', 's1', 'c1', 1000, ?, 'WORK', 1, 'clean', 'queued')",
    [id, target, targetCell, payload, `idem_${id}`],
  );
};

const buildV1Db = (dbPath: string): void => {
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
  const v1Ddl = [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()]
    .filter((sql) => !sql.includes("idx_signals_partition") && !sql.includes("idx_journal_commit_seq"))
    .map((sql) =>
      sql
        .replace(", partition_key TEXT)", ")")
        .replace(", commit_seq INTEGER NOT NULL DEFAULT 0)", ")")
        .replace(
          ", commit_seq INTEGER, state_epoch INTEGER NOT NULL DEFAULT 0, schema_ver INTEGER NOT NULL DEFAULT 1, taint TEXT NOT NULL DEFAULT 'clean' CHECK (taint IN ('clean','untrusted')), deleted_at INTEGER, post_state_zst BLOB)",
          ")",
        ),
    );
  for (const sql of v1Ddl) db.exec(sql);
  db.run("INSERT INTO runtime_meta (id, instance_id, instance_config_json) VALUES (1, 'inst_v1', ?)", [CONFIG_JSON]);
  seedRegistry(db);
  insertSignal(db, "sig_order", "order.go", "order", canonicalizeJcs({ order_id: "42" }));
  insertSignal(db, "sig_solo", "solo.go", "solo", canonicalizeJcs({ hello: "world" }));
  db.exec("PRAGMA user_version = 1;");
  db.close();
};

describe("schema migrations", () => {
  test("fresh empty database opens at v3 and reopens", () => {
    const dbPath = join(makeDir("fresh"), "capcli.db");
    const store = openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } });
    initRuntimeMeta(store, "inst_fresh", CONFIG_JSON);
    store.close();
    const again = openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } });
    again.close();
    const db = new Database(dbPath, { readonly: true });
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(3);
    db.close();
  });

  test("v1 fixture migrates to v3 with backup, intact data, idempotent reopen", () => {
    const dir = makeDir("v1");
    const dbPath = join(dir, "capcli.db");
    buildV1Db(dbPath);
    const store = openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } });
    store.close();
    const db = new Database(dbPath, { readonly: true });
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(3);
    const rows = db.query<{ id: string; partition_key: string | null }, []>("SELECT id, partition_key FROM signals ORDER BY id").all();
    expect(rows).toEqual([
      { id: "sig_order", partition_key: null },
      { id: "sig_solo", partition_key: null },
    ]);
    expect(db.query<{ instance_id: string }, []>("SELECT instance_id FROM runtime_meta WHERE id = 1").get()?.instance_id).toBe("inst_v1");
    db.close();
    const backups = readdirSync(join(dir, "private")).filter((f) => f === "pre-migration-v1-to-v3.db");
    expect(backups.length).toBe(1);
    const again = openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } });
    again.close();
    expect(readdirSync(join(dir, "private")).filter((f) => f.startsWith("pre-migration-")).length).toBe(1);
  });

  test("downgrade from future version refuses and leaves file untouched", () => {
    const dbPath = join(makeDir("future"), "capcli.db");
    const store = openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } });
    initRuntimeMeta(store, "inst_future", CONFIG_JSON);
    store.close();
    const db = new Database(dbPath);
    db.exec("PRAGMA user_version = 99;");
    db.close();
    const before = fileHash(dbPath);
    expect(errorCodeOf(() => openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } }))).toBe(DiagCode.E_SCHEMA_DRIFT);
    expect(fileHash(dbPath)).toBe(before);
  });

  test("foreign v0 database with tables refuses and leaves file untouched", () => {
    const dbPath = join(makeDir("foreign"), "capcli.db");
    const db = new Database(dbPath, { create: true });
    db.exec("CREATE TABLE foreign_thing (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO foreign_thing VALUES (1, 'keep me');");
    db.close();
    const before = fileHash(dbPath);
    expect(errorCodeOf(() => openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } }))).toBe(DiagCode.E_SCHEMA_DRIFT);
    expect(fileHash(dbPath)).toBe(before);
  });

  test("schema fingerprint drift refuses; dynamic cell indexes are allowed", () => {
    const dbPath = join(makeDir("drift"), "capcli.db");
    const store = openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } });
    initRuntimeMeta(store, "inst_drift", CONFIG_JSON);
    store.close();
    const db = new Database(dbPath);
    db.exec("CREATE INDEX idx_cell_order_abc123 ON cells(scope_key) WHERE cell_type = 'order' AND deleted_at IS NULL;");
    db.close();
    openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } }).close();
    const db2 = new Database(dbPath);
    db2.exec("DROP INDEX idx_signals_corr;");
    db2.close();
    expect(errorCodeOf(() => openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } }))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });

  test("mid-step fault rolls back statements and user_version", () => {
    const dbPath = join(makeDir("fault"), "capcli.db");
    buildV1Db(dbPath);
    const handle = openRawStore(dbPath);
    const code = errorCodeOf(() =>
      applyMigrationStep(handle, {
        fromVersion: 1,
        toVersion: 2,
        statements: ["ALTER TABLE signals ADD COLUMN partition_key TEXT", "INSERT INTO missing_table VALUES (1)"],
      }),
    );
    expect(code).toBe(DiagCode.E_SCHEMA_DRIFT);
    handle.close();
    const db = new Database(dbPath, { readonly: true });
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(1);
    const cols = db
      .query<{ name: string }, []>("PRAGMA table_info(signals)")
      .all()
      .map((r) => r.name);
    expect(cols.includes("partition_key")).toBe(false);
    db.close();
  });
});

const makeClaimStore = (label: string): { dbPath: string; store: ReturnType<typeof openEngineStore> } => {
  const dbPath = join(makeDir(label), "capcli.db");
  const store = openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } });
  initRuntimeMeta(store, `inst_${label}`, CONFIG_JSON);
  const db = new Database(dbPath);
  seedRegistry(db);
  db.close();
  return { dbPath, store };
};

describe("snapshot restore", () => {
  test("restoring a v1 snapshot boots through migration open", async () => {
    const dir = makeDir("restore");
    const snapPath = join(dir, "snap.db");
    buildV1Db(snapPath);
    const dbPath = join(dir, "capcli.db");
    writeFileSync(dbPath, "previous local db");
    await restoreFromSnapshot(dbPath, snapPath, 2_000);
    const db = new Database(dbPath, { readonly: true });
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(3);
    expect(
      db.query<{ partition_key: string | null }, []>("SELECT partition_key FROM signals WHERE id = 'sig_order'").get()?.partition_key,
    ).toBeNull();
    db.close();
    openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } }).close();
  });
});

describe("claimNextSignals", () => {
  test("poison payload is DLQ-flagged and does not brick other claims", () => {
    const { dbPath, store } = makeClaimStore("poison");
    const db = new Database(dbPath);
    insertSignal(db, "sig_poison", "order.go", "order", '{"order_id":');
    insertSignal(db, "sig_good", "solo.go", "solo", canonicalizeJcs({ ok: true }));
    db.close();
    const claimed = claimNextSignals(store, 2_000, 10, 1_500);
    expect(claimed.map((s) => s.id)).toEqual(["sig_good"]);
    const check = new Database(dbPath, { readonly: true });
    const poison = check
      .query<{ status: string; audit_meta_json: string }, []>("SELECT status, audit_meta_json FROM signals WHERE id = 'sig_poison'")
      .get();
    expect(poison?.status).toBe("dlq");
    expect(poison?.audit_meta_json.includes('"poison_payload":true')).toBe(true);
    check.close();
    store.close();
  });

  test("two claimers: one wins per partition, second gets nothing new", () => {
    const { dbPath, store } = makeClaimStore("race");
    const db = new Database(dbPath);
    insertSignal(db, "sig_a1", "order.go", "order", canonicalizeJcs({ order_id: "7" }));
    insertSignal(db, "sig_a2", "order.go", "order", canonicalizeJcs({ order_id: "7" }));
    insertSignal(db, "sig_b1", "order.go", "order", canonicalizeJcs({ order_id: "8" }));
    db.close();
    const second = openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } });
    const firstClaim = claimNextSignals(store, 2_000, 10, 1_500);
    const secondClaim = claimNextSignals(second, 2_000, 10, 1_500);
    expect(firstClaim.map((s) => s.id).sort()).toEqual(["sig_a1", "sig_b1"]);
    expect(firstClaim.map((s) => s.partition_key).sort()).toEqual(["7", "8"]);
    expect(secondClaim).toEqual([]);
    second.close();
    store.close();
  });

  test("registry parse is cached by bundle sha", () => {
    const { dbPath, store } = makeClaimStore("regcache");
    const db = new Database(dbPath);
    insertSignal(db, "sig_r1", "solo.go", "solo", canonicalizeJcs({ ok: true }));
    insertSignal(db, "sig_r2", "solo.go", "solo", canonicalizeJcs({ ok: true }));
    db.close();
    expect(claimNextSignals(store, 2_000, 1, 1_500).map((s) => s.id)).toEqual(["sig_r1"]);
    const corrupt = new Database(dbPath);
    corrupt.run("UPDATE applied_bundles SET registry_json = 'not json' WHERE bundle_sha256 = ?", [SHA64]);
    corrupt.exec("UPDATE signals SET status = 'queued', leased_until = NULL WHERE id = 'sig_r1';");
    corrupt.close();
    expect(claimNextSignals(store, 3_000, 1, 1_600).map((s) => s.id)).toEqual(["sig_r1"]);
    store.close();
  });

  test("cutover lock blocks claims until released", () => {
    const { dbPath, store } = makeClaimStore("cutover");
    const db = new Database(dbPath);
    insertSignal(db, "sig_c1", "solo.go", "solo", canonicalizeJcs({ ok: true }));
    db.exec("UPDATE runtime_meta SET cutover_locked = 1 WHERE id = 1;");
    db.close();
    expect(claimNextSignals(store, 2_000, 10, 1_500)).toEqual([]);
    const db2 = new Database(dbPath);
    db2.exec("UPDATE runtime_meta SET cutover_locked = 0 WHERE id = 1;");
    db2.close();
    expect(claimNextSignals(store, 2_000, 10, 1_500).map((s) => s.id)).toEqual(["sig_c1"]);
    store.close();
  });
});

describe("deleteArchivedJournalRows", () => {
  test("deletes 40000 seqs in chunks within one transaction", () => {
    const { dbPath, store } = makeClaimStore("journal");
    const db = new Database(dbPath);
    db.transaction(() => {
      for (let i = 1; i <= 40_000; i += 1) {
        db.run(
          "INSERT INTO journal (turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, input_json, ctx_ts, outcome, duration_ms, attempts, budget_spent, effects_json, logs_json, ingest_ts) VALUES (?, 's', 'c', 'solo.go', 'solo', '_singleton', 's1', 'p1', '{}', 1, 'committed', 1, 1, 0, '[]', '[]', 1)",
          [`turn_${i}`],
        );
      }
    })();
    db.close();
    const seqs = Array.from({ length: 40_000 }, (_, i) => i + 1);
    expect(deleteArchivedJournalRows(store, seqs)).toBe(40_000);
    const remaining = withEngineDb(store, "ro", (session) => session.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM journal")?.cnt);
    expect(remaining).toBe(0);
    store.close();
  });
});

describe("cold cell worker isolation", () => {
  test("module counter and scope secret do not survive to turn 2", async () => {
    const dir = makeDir("worker");
    const workerFile = join(dir, "cell.js");
    writeFileSync(
      workerFile,
      [
        "let counter = 0;",
        "let secret = null;",
        "const input = JSON.parse(await new Response(Bun.stdin.stream()).text());",
        "counter += 1;",
        "if (input.payload && typeof input.payload.secret === 'string') secret = input.payload.secret;",
        "console.log(JSON.stringify({ effects: [], logs: [`counter=${counter}`, `secret=${secret}`] }));",
      ].join("\n"),
    );
    const envelope = (payload: { secret?: string }) => ({
      state: null,
      message: "go",
      payload,
      prefetched_views: {},
      ctx: {
        ts: 1_000,
        scope_key: "s1",
        taint: "clean" as const,
        corr_id: "c1",
        epoch: 1,
        partition_key: "_singleton",
        permit_id: "p1",
        signal_id: "sig1",
      },
    });
    const turn1 = await runColdCellWorker({
      workerFile,
      input: envelope({ secret: "scope-secret-value" }),
      timeoutMs: 10_000,
      maxEgressBytes: 65_536,
    });
    const turn2 = await runColdCellWorker({
      workerFile,
      input: envelope({}),
      timeoutMs: 10_000,
      maxEgressBytes: 65_536,
    });
    expect(turn1.logs).toEqual(["counter=1", "secret=scope-secret-value"]);
    expect(turn2.logs).toEqual(["counter=1", "secret=null"]);
  });
});
