import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, DiagCode, canonicalizeJcs, deriveTurnUuid } from "@capcli/protocol";
import { hmacSha256Hex } from "@capcli/runtime";
import { writeAtomicBytes as writeFileAtomicAdapter } from "@capcli/runtime";
import { insertDeniedJournal } from "../src/admit.wire.js";
import { claimNextSignals, reclaimExpiredLeases } from "../src/claim.wire.js";

import { createBackupSnapshot } from "../src/backup.wire.js";
import { planTurnCommitCore, planTurnFaultCore } from "../src/dispatch.core.js";
import type { EngineStore } from "../src/engine.types.js";
import { buildClaimedTurnContextCore, buildTurnInputCore } from "../src/exec.core.js";
import { openEngineStore } from "../src/instance.wire.js";
import { readJournalByCorrScoped } from "../src/journal.wire.js";
import { aggregateCellCounts, readCellCountByType } from "../src/metrics.wire.js";
import { commitTurnFaultPlan, readIoOutboxItem } from "../src/outbox.wire.js";
import { insertSignalInTxn } from "../src/signal-queue.wire.js";
import type { JournalInsert, SignalRow } from "../src/store-rows.types.js";
import { buildCoreSchemaDdlCore, buildJournalIndexDdlCore } from "../src/store-schema.core.js";
import { inImmediateTxn, withReadonlyViewDb, withStoreDb } from "../src/store.wire.js";

const tmpRoots: string[] = [];

const makeStore = (label: string): EngineStore => {
  const dir = mkdtempSync(join(tmpdir(), `capcli-engine-${label}-`));
  tmpRoots.push(dir);
  const store = openEngineStore(join(dir, "capcli.db"), { kind: "bootstrap" });
  for (const ddl of [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()]) withStoreDb(store, "rw", (db) => void db.exec(ddl));
  withStoreDb(store, "rw", (db) =>
    db.run("INSERT INTO runtime_meta (id, instance_id, instance_config_json) VALUES (1, 'itest', ?)", [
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
    ]),
  );
  return store;
};

afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const syntheticSignal = (overrides: Partial<SignalRow> & { readonly id: string }): SignalRow => ({
  target: `${overrides.id}.go`,
  partition_key: null,
  target_cell: null,
  payload_ref: "payload://p",
  permit_id: "perm_1",
  root_id: "perm_root",
  scope_key: "s1",
  corr_id: "corr_1",
  causation_id: null,
  cancel_key: null,
  deliver_at: 1_000,
  idempotency_key: `idem_${overrides.id}`,
  priority: "WORK",
  schema_ver: 1,
  precondition_json: null,
  taint: "clean",
  status: "queued",
  leased_until: null,
  attempts: 0,
  audit_meta_json: null,
  ...overrides,
});

const sha64 = "a".repeat(64);

const registryWithSubscriber = (): string =>
  canonicalizeJcs({
    bundle_sha256: sha64,
    limits: DEFAULT_SYSTEM_LIMITS,
    blobs: DEFAULT_SYSTEM_BLOBS,
    cells: {
      subscriber: {
        schema_ver: 3,
        concurrency: { mode: "singleton" },
        required_rights: [],
        state_schema: null,
        transitions: {},
        messages: {},
        subscribes: {
          "topic.order.created": { schema: { kind: "primitive", primitive: "string" }, require_clean: true },
        },
        prefetch: {},
      },
    },
    views: {},
    resources: {},
  });

const registryWithSingletonCells = (cellIds: readonly string[]): string =>
  canonicalizeJcs({
    bundle_sha256: sha64,
    limits: DEFAULT_SYSTEM_LIMITS,
    blobs: DEFAULT_SYSTEM_BLOBS,
    cells: Object.fromEntries(
      cellIds.map((cellId) => [
        cellId,
        {
          schema_ver: 1,
          concurrency: { mode: "singleton" },
          required_rights: [],
          state_schema: null,
          transitions: {},
          messages: {},
          subscribes: {},
          prefetch: {},
        },
      ]),
    ),
    views: {},
    resources: {},
  });

const journalInsert = (overrides: Partial<JournalInsert> & { readonly turn_id: string; readonly corr_id: string }): JournalInsert => ({
  signal_id: "sig_1",
  target: "order.create",
  cell_type: "order",
  partition_key: "_singleton",
  scope_key: "s1",
  permit_id: "perm_1",
  audit_meta_json: null,
  input_json: '{"value":1}',
  pre_state_json: null,
  prefetched_json: null,
  ctx_ts: 1_000,
  outcome: "denied",
  duration_ms: 1,
  attempts: 1,
  budget_spent: 0,
  error_code: DiagCode.E_PERMISSION_DENIED,
  state_diff_json: null,
  effects_json: "[]",
  logs_json: "[]",
  ingest_ts: 1_000,
  ...overrides,
});

describe("topic fan-out dispatch", () => {
  test("topic signal resolves subscribe spec via target_cell, not cell messages", () => {
    const signal = syntheticSignal({ id: "sig_topic", target: "topic.order.created", target_cell: "subscriber", taint: "untrusted" });
    const ctx = buildClaimedTurnContextCore(
      signal,
      null,
      { cell: null, permit: null, root_permit: null, corr_turn_count: 0, registry_json: registryWithSubscriber() },
      { max_attempts: 3, max_call_egress_bytes: 65_536 },
    );
    expect(ctx.require_clean).toBe(true);
    expect(ctx.cell_mode).toBe("singleton");
    expect(ctx.partition_key).toBe("_singleton");
    expect(ctx.input_schema).toEqual({ kind: "primitive", primitive: "string", meta: {} });
    expect(ctx.topic_subscribers["topic.order.created"]).toEqual(["subscriber"]);
    expect(ctx.cell_schema_vers["subscriber"]).toBe(3);
    const turn_input = buildTurnInputCore(signal, 1_000, ctx, {});
    expect(turn_input.message).toBe("topic.order.created");
    const plan = planTurnCommitCore({
      signal,
      ctx,
      output: { effects: [{ kind: "Mutate", mode: "set", next_state: "ok" }], logs: [] },
      redacted_input_json: "{}",
      redactedPrefetchedJson: null,
      redactedPreStateJson: null,
      redactedLogs: [],
      nowMs: 1_000,
      durationMs: 1,
      hmac: hmacSha256Hex,
    });
    expect(plan.cell_write?.cell_type).toBe("subscriber");
    const sendPlan = planTurnCommitCore({
      signal: syntheticSignal({ id: "sig_parent" }),
      ctx,
      output: { effects: [{ kind: "Send", target: "topic.order.created", payload: "hi", dedup_key: "dedup_1" }], logs: [] },
      redacted_input_json: "{}",
      redactedPrefetchedJson: null,
      redactedPreStateJson: null,
      redactedLogs: [],
      nowMs: 1_000,
      durationMs: 1,
      hmac: hmacSha256Hex,
    });
    expect(sendPlan.child_signals[0]?.idempotency_key).toBe("dedup_1");
  });
});

describe("regressions: backup, partition quarantine, dlq count, at_most_once, fault guard", () => {
  test("createBackupSnapshot generates valid snap_<ts>_<hex8> id", () => {
    const store = makeStore("backup");
    const dir = mkdtempSync(join(tmpdir(), "capcli-bk-"));
    tmpRoots.push(dir);
    const snap = createBackupSnapshot(store, dir, 2_000);
    expect(snap.snapshot_id).toMatch(/^snap_[0-9]+_[0-9a-f]{8}$/);
    store.close();
  });
  test("quarantining order:1 does not freeze order:2; dlq counts match rows", () => {
    const store = makeStore("part");
    inImmediateTxn(store, (db) => {
      db.run(
        "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, paused_until, retired_at, deleted_at, last_ts) VALUES ('order','s1','1',1,1,'clean','{}','quarantined',NULL,NULL,NULL,1000)",
      );
      db.run(
        "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, paused_until, retired_at, deleted_at, last_ts) VALUES ('order','s1','2',1,1,'clean','{}','active',NULL,NULL,NULL,1000)",
      );
      insertSignalInTxn(store, db, syntheticSignal({ id: "s_q1", target: "order:1.go" }));
      insertSignalInTxn(store, db, syntheticSignal({ id: "s_q2", target: "order:2.go" }));
      insertSignalInTxn(store, db, syntheticSignal({ id: "d1", target: "order:1.go", status: "dlq" }));
      insertSignalInTxn(store, db, syntheticSignal({ id: "d2", target: "order:1.go", status: "dlq" }));
    });
    expect(claimNextSignals(store, 2_000, 10, 1_500).map((s) => s.id)).toEqual(["s_q2"]);
    expect(readCellCountByType(store, "order", "s1").dlq).toBe(2);
    expect(aggregateCellCounts(store, "s1").find((c) => c.cell_type === "order")?.dlq).toBe(2);
    store.close();
  });
  test("reclaimExpiredLeases marks at_most_once outbox rows ambiguous", () => {
    const store = makeStore("amo");
    const reg = canonicalizeJcs({
      bundle_sha256: sha64,
      limits: DEFAULT_SYSTEM_LIMITS,
      blobs: DEFAULT_SYSTEM_BLOBS,
      cells: {},
      views: {},
      resources: {
        r1: {
          id: "r1",
          http: {
            base_url_ref: "endpoint://r1",
            auth: { type: "bearer", vault_ref: "vault://r1/k" },
            rate_limit: { calls_per_min: 1, calls_per_month: 10 },
          },
          operations: {
            charge: {
              method: "POST",
              path: "/c",
              delivery: "at_most_once",
              req: { kind: "primitive", primitive: "string", meta: {} },
              res: { kind: "primitive", primitive: "string", meta: {} },
            },
          },
          vault_refs: ["vault://r1/k"],
        },
      },
    });
    inImmediateTxn(store, (db) => {
      db.run(
        "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', 1000)",
        [sha64, reg],
      );
      db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [sha64]);
      db.run(
        "INSERT INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, leased_until, status, created_at) VALUES ('io1','sig','p','r1','charge','s1','\"x\"','','k',1000,1,1000,'in_flight',1000)",
      );
    });
    reclaimExpiredLeases(store, 2_000);
    const status = withReadonlyViewDb(store, (db) => db.get<{ status: string }>("SELECT status FROM io_outbox WHERE id = 'io1'")?.status);
    expect(status).toBe("ambiguous");
    store.close();
  });
  test("un-debited engine fault never refunds budget", () => {
    const store = makeStore("refund");
    const plan = planTurnFaultCore({
      signal: syntheticSignal({ id: "sf", status: "leased" }),
      error_code: DiagCode.E_TXN_TIMEOUT,
      culprit: "engine",
      reason: "boom",
      nowMs: 1_000,
      durationMs: 1,
      max_attempts: 3,
      budget_debited: false,
      hmac: hmacSha256Hex,
      leak_confidence: null,
    });
    expect(plan.refund_budget_permit_ids).toEqual([]);
    expect(commitTurnFaultPlan(store, plan).claimed).toBe(0);
    store.close();
  });
});

describe("claim filters unhealthy cells", () => {
  test("quarantined/paused/retired cell signals are not claimed", () => {
    const store = makeStore("claim");
    inImmediateTxn(store, (db) => {
      for (const [type, status] of [
        ["c_ok", "active"],
        ["c_quar", "quarantined"],
        ["c_pause", "paused"],
        ["c_ret", "retired"],
      ] as const) {
        db.run(
          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, paused_until, retired_at, deleted_at, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)",
          [type, "s1", "_singleton", 1, 1, "clean", "{}", status, 1_000],
        );
        insertSignalInTxn(store, db, syntheticSignal({ id: `sig_${type}`, target: `${type}.go` }));
      }
      const reg = registryWithSingletonCells(["c_ok", "c_quar", "c_pause", "c_ret"]);
      db.run(
        "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', 1000)",
        [sha64, reg],
      );
      db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [sha64]);
    });
    const claimed = claimNextSignals(store, 2_000, 10, 1_500);
    const ids = claimed.map((s) => s.id).sort();
    expect(ids).toEqual(["sig_c_ok"]);
    store.close();
  });
});

describe("io quota self-exclusion", () => {
  test("current outboxId is excluded from counts", () => {
    const store = makeStore("quota");
    inImmediateTxn(store, (db) => {
      const sql =
        "INSERT INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, created_at) VALUES (?, ?, 'perm_1', ?, 'get', 's1', '{}', 'reply', ?, ?, 0, 'pending', ?)";
      db.run(sql, ["io_a", "sig_a", "r1", "idem_a_1", 1_000, 1_000]);
      db.run(sql, ["io_b", "sig_b", "r1", "idem_b", 1_000, 1_000]);
      db.run(sql, ["io_c", "sig_c", "r1", "idem_c", 1_000, 1_000 - 120_000]);
      db.run(sql, ["io_d", "sig_d", "r2", "idem_d", 1_000, 1_000]);
    });
    const rec = readIoOutboxItem(store, "io_a", 1_000);
    expect(rec.row.id).toBe("io_a");
    expect(rec.permit_id).toBe("perm_1");
    expect(rec.min_count).toBe(1);
    expect(rec.month_count).toBe(2);
    store.close();
  });
});

describe("admission deny path atomicity", () => {
  test("deny journals, inserts nothing, bumps write_seq", () => {
    const store = makeStore("deny");
    insertDeniedJournal(store, journalInsert({ turn_id: "turn_deny_1", corr_id: "corr_deny" }), null, 1_000);
    const rows = readJournalByCorrScoped(store, "corr_deny", "s1");
    expect(rows.length).toBe(1);
    expect(rows[0]?.outcome).toBe("denied");
    expect(rows[0]?.error_code).toBe(DiagCode.E_PERMISSION_DENIED);
    const seq = withReadonlyViewDb(store, (db) => db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1"));
    expect(seq?.write_seq).toBe(1);
    store.close();
  });
});

describe("deterministic ids and atomic writer", () => {
  test("deriveTurnUuid is deterministic and input-sensitive", () => {
    const a1 = deriveTurnUuid("perm_1", "sig_1", 0, hmacSha256Hex);
    const a2 = deriveTurnUuid("perm_1", "sig_1", 0, hmacSha256Hex);
    const b = deriveTurnUuid("perm_1", "sig_2", 0, hmacSha256Hex);
    const c = deriveTurnUuid("perm_1", "sig_1", 1, hmacSha256Hex);
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).not.toBe(c);
    expect(a1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test("writeFileAtomicAdapter refuses non-regular overwrite", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-engine-write-"));
    tmpRoots.push(dir);
    const existing = join(dir, "existing.txt");
    writeFileSync(existing, "keep");
    const link = join(dir, "link.txt");
    if (process.platform === "win32") {
      const targetDir = join(dir, "target-dir");
      mkdirSync(targetDir);
      symlinkSync(targetDir, link, "junction");
    } else {
      symlinkSync(existing, link);
    }
    expect(() => writeFileAtomicAdapter(link, new TextEncoder().encode("evil"), { mode: 0o600 })).toThrow();
    expect(readText(existing)).toBe("keep");
    writeFileAtomicAdapter(join(dir, "fresh.txt"), new TextEncoder().encode("ok"), { mode: 0o600 });
    expect(readText(join(dir, "fresh.txt"))).toBe("ok");
  });
});

const readText = (filePath: string): string => readFileSync(filePath, "utf8");

describe("signal insert partition_key", () => {
  test("embedded, payload-derived, and singleton partition keys are written at insert", () => {
    const store = makeStore("signal-partition");
    const sha = "d".repeat(64);
    const cell = (concurrency: object) => ({
      schema_ver: 1,
      concurrency,
      required_rights: [],
      state_schema: null,
      transitions: {},
      messages: {},
      subscribes: {},
      prefetch: {},
    });
    const registry = canonicalizeJcs({
      bundle_sha256: sha,
      limits: DEFAULT_SYSTEM_LIMITS,
      blobs: DEFAULT_SYSTEM_BLOBS,
      cells: { order: cell({ mode: "partitioned", partition_by: "order_id" }), solo: cell({ mode: "singleton" }) },
      views: {},
      resources: {},
    });
    try {
      inImmediateTxn(store, (db) => {
        db.run(
          "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', x'', 1)",
          [sha, registry],
        );
        db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [sha]);
      });
      inImmediateTxn(store, (txn) => {
        insertSignalInTxn(
          store,
          txn,
          syntheticSignal({ id: "s_embedded", target: "order:9.go", payload_ref: "{}", idempotency_key: "k1" }),
        );
        insertSignalInTxn(
          store,
          txn,
          syntheticSignal({ id: "s_payload", target: "order.go", payload_ref: '{"order_id":"42"}', idempotency_key: "k2" }),
        );
        insertSignalInTxn(store, txn, syntheticSignal({ id: "s_solo", target: "solo.go", payload_ref: "{}", idempotency_key: "k3" }));
      });
      const rows = withReadonlyViewDb(store, (db) =>
        db.all<{ readonly id: string; readonly target_cell: string; readonly partition_key: string }>(
          "SELECT id, target_cell, partition_key FROM signals ORDER BY id",
        ),
      );
      expect(rows).toEqual([
        { id: "s_embedded", target_cell: "order", partition_key: "9" },
        { id: "s_payload", target_cell: "order", partition_key: "42" },
        { id: "s_solo", target_cell: "solo", partition_key: "_singleton" },
      ]);
    } finally {
      store.close();
    }
  });
});
