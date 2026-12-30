import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SqlScalar } from "@capcli/protocol";
import type { TurnCommitPlan, TurnFaultPlan } from "../src/driver.types.js";
import { grantPermit } from "../src/permit.wire.js";
import { openEngineStore } from "../src/store-boot.wire.js";
import { withEngineDb } from "../src/store-txn.wire.js";
import type { EngineStore, JournalInsert, SignalInsert, SignalRow } from "../src/store.types.js";
import { initRuntimeMeta } from "../src/store.wire.js";
import {
  commitTurnFaultPlan,
  commitTurnPlan,
  markIoOutboxResult,
  reconcileAmbiguousIoRow,
  settleScenarioOutboxItem,
  stageIoProbeOutbox,
} from "../src/turn-commit.wire.js";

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

interface Fixture {
  readonly store: EngineStore;
  readonly dir: string;
  readonly permitId: string;
}

const makeFixture = (): Fixture => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-cov2tc-"));
  const store = openEngineStore({ dbPath: join(dir, "private", "capcli.db"), policy: { kind: "bootstrap" } });
  initRuntimeMeta(store, "inst_cov2tc", CONFIG);
  const grant = grantPermit(store, {
    root_id: "root",
    principal: "human",
    taint: "clean",
    scope_key: "tenant",
    rights: ["*"],
    turn_budget: 100,
  });
  return { store, dir, permitId: grant.permit_id };
};

const closeFixture = (fx: Fixture): void => {
  fx.store.close();
  rmSync(fx.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
};

const query = <T>(fx: Fixture, sql: string, params: SqlScalar[] = []): T[] =>
  withEngineDb(fx.store, "ro", (db) => [...db.all<T>(sql, params)]);

const insertSignal = (
  fx: Fixture,
  id: string,
  status: string,
  over: { target?: string; cancelKey?: string | null; corrId?: string } = {},
): void => {
  withEngineDb(fx.store, "rw", (db) => {
    db.run(
      `INSERT INTO signals (id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, cancel_key,
        deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json, partition_key)
       VALUES (?, ?, NULL, '{}', ?, ?, 'tenant', ?, NULL, ?, 1000, ?, 'WORK', 1, NULL, 'clean', 0, NULL, ?, NULL, NULL)`,
      [
        id,
        over.target ?? "order.create",
        fx.permitId,
        fx.permitId,
        over.corrId ?? `corr_${id}`,
        over.cancelKey ?? null,
        `idem_${id}`,
        status,
      ],
    );
  });
};

const journalRow = (fx: Fixture, signalId: string, outcome: JournalInsert["outcome"] = "committed"): JournalInsert => ({
  turn_id: `turn_${signalId}`,
  signal_id: signalId,
  corr_id: `corr_${signalId}`,
  target: "order.create",
  cell_type: "order",
  partition_key: "_singleton",
  scope_key: "tenant",
  permit_id: fx.permitId,
  audit_meta_json: null,
  input_json: "{}",
  pre_state_json: null,
  prefetched_json: null,
  ctx_ts: 2000,
  outcome,
  duration_ms: 3,
  attempts: 1,
  budget_spent: 1,
  error_code: null,
  state_diff_json: null,
  effects_json: "[]",
  logs_json: "[]",
  ingest_ts: 2000,
});

const childSignal = (fx: Fixture, id: string): SignalInsert => ({
  id,
  target: "order.create",
  target_cell: "order",
  partition_key: "_singleton",
  payload_ref: "{}",
  permit_id: fx.permitId,
  root_id: fx.permitId,
  scope_key: "tenant",
  corr_id: `corr_${id}`,
  causation_id: null,
  cancel_key: null,
  deliver_at: 3000,
  idempotency_key: `idem_${id}`,
  priority: "WORK",
  schema_ver: 1,
  precondition_json: null,
  taint: "clean",
  status: "queued",
  audit_meta_json: null,
});

const commitPlan = (fx: Fixture, over: Partial<TurnCommitPlan> = {}): TurnCommitPlan => ({
  postStateJson: null,
  signalId: "sig_main",
  terminalStatus: "committed",
  cancelTargetPrefix: "order.",
  cellWrite: null,
  cancelMatches: [],
  childSignals: [],
  ioOutboxItems: [],
  journalRow: journalRow(fx, "sig_main"),
  ...over,
});

describe("commitTurnPlan", () => {
  test("set write with child, io item, cancel matches and journal commit_seq", () => {
    const fx = makeFixture();
    try {
      insertSignal(fx, "sig_main", "leased");
      insertSignal(fx, "sig_cancel_key", "queued", { cancelKey: "ck1" });
      insertSignal(fx, "sig_cancel_corr", "queued", { corrId: "corrX" });
      insertSignal(fx, "sig_keep", "queued", { cancelKey: "ck2", target: "other.create" });
      const result = commitTurnPlan(
        fx.store,
        commitPlan(fx, {
          postStateJson: JSON.stringify({ total: 5, status: "open" }),
          cellWrite: {
            cellType: "order",
            scopeKey: "tenant",
            partitionKey: "_singleton",
            mode: "set",
            nextJsonState: JSON.stringify({ total: 5, status: "open" }),
            nextTaint: "clean",
            nextEpoch: 1,
            schemaVer: 1,
            lastTs: 2000,
          },
          cancelMatches: [
            { matchKind: "cancel_key", matchValue: "ck1" },
            { matchKind: "corr_id", matchValue: "corrX" },
          ],
          childSignals: [childSignal(fx, "sig_child")],
          ioOutboxItems: [
            {
              id: "io_1",
              signal_id: "sig_main",
              permit_id: fx.permitId,
              resource_id: "probe",
              op: "echo",
              scope_key: "tenant",
              req_json: "{}",
              reply_to: "order.create",
              idempotency_key: "io-key-1",
              deliver_at: 2000,
              created_at: 2000,
              status: "pending",
            },
          ],
        }),
      );
      expect(result).toEqual({ claimed: 1, committed: 1, failed: 0 });
      const cells = query<{ json_state: string; status: string }>(fx, "SELECT json_state, status FROM cells WHERE cell_type = 'order'");
      expect(cells.length).toBe(1);
      expect(JSON.parse(cells[0]?.json_state ?? "{}")).toEqual({ total: 5, status: "open" });
      const statuses = query<{ id: string; status: string }>(fx, "SELECT id, status FROM signals ORDER BY id");
      expect(statuses).toContainEqual({ id: "sig_main", status: "committed" });
      expect(statuses).toContainEqual({ id: "sig_cancel_key", status: "cancelled" });
      expect(statuses).toContainEqual({ id: "sig_cancel_corr", status: "cancelled" });
      expect(statuses).toContainEqual({ id: "sig_keep", status: "queued" });
      expect(statuses).toContainEqual({ id: "sig_child", status: "queued" });
      expect(query(fx, "SELECT id FROM io_outbox WHERE id = 'io_1'").length).toBe(1);
      const journal = query<{ commit_seq: number | null; post_state_zst: Uint8Array | null }>(
        fx,
        "SELECT commit_seq, post_state_zst FROM journal WHERE signal_id = 'sig_main'",
      );
      expect(journal[0]?.commit_seq).not.toBeNull();
      expect(journal[0]?.post_state_zst === null).toBe(false);
    } finally {
      closeFixture(fx);
    }
  });
  test("delete write tombstones cell; dlq terminal counts failed", () => {
    const fx = makeFixture();
    try {
      insertSignal(fx, "sig_main", "leased");
      commitTurnPlan(
        fx.store,
        commitPlan(fx, {
          postStateJson: JSON.stringify({ total: 1 }),
          cellWrite: {
            cellType: "order",
            scopeKey: "tenant",
            partitionKey: "_singleton",
            mode: "set",
            nextJsonState: JSON.stringify({ total: 1 }),
            nextTaint: "clean",
            nextEpoch: 1,
            schemaVer: 1,
            lastTs: 2000,
          },
        }),
      );
      insertSignal(fx, "sig_del", "leased");
      const result = commitTurnPlan(
        fx.store,
        commitPlan(fx, {
          signalId: "sig_del",
          terminalStatus: "dlq",
          journalRow: journalRow(fx, "sig_del", "dlq"),
          cellWrite: {
            cellType: "order",
            scopeKey: "tenant",
            partitionKey: "_singleton",
            mode: "delete",
            nextJsonState: null,
            nextTaint: "clean",
            nextEpoch: 2,
            schemaVer: 1,
            lastTs: 3000,
          },
        }),
      );
      expect(result).toEqual({ claimed: 1, committed: 0, failed: 1 });
      const cells = query<{ status: string; deleted_at: number | null }>(
        fx,
        "SELECT status, deleted_at FROM cells WHERE cell_type = 'order'",
      );
      expect(cells[0]?.status).toBe("deleted");
      expect(cells[0]?.deleted_at).toBe(3000);
    } finally {
      closeFixture(fx);
    }
  });
  test("non-leased signal is a no-op claim", () => {
    const fx = makeFixture();
    try {
      insertSignal(fx, "sig_main", "queued");
      expect(commitTurnPlan(fx.store, commitPlan(fx))).toEqual({ claimed: 0, committed: 0, failed: 0 });
      expect(query(fx, "SELECT seq FROM journal").length).toBe(0);
      expect(query<{ status: string }>(fx, "SELECT status FROM signals WHERE id = 'sig_main'")[0]?.status).toBe("queued");
    } finally {
      closeFixture(fx);
    }
  });
});

describe("commitTurnFaultPlan", () => {
  const faultPlan = (fx: Fixture, over: Partial<TurnFaultPlan> = {}): TurnFaultPlan => ({
    signalId: "sig_main",
    nextSignalStatus: "queued",
    nextDeliverAt: 9000,
    quarantineCell: null,
    revokePermitId: null,
    refundBudgetPermitIds: [],
    pauseEngineDispatch: false,
    journalRow: journalRow(fx, "sig_main", "cell_fault"),
    ...over,
  });
  test("quarantine, revoke, refund and requeue", () => {
    const fx = makeFixture();
    try {
      insertSignal(fx, "sig_main", "leased");
      insertSignal(fx, "sig_queued", "queued");
      withEngineDb(fx.store, "rw", (db) => {
        db.run(
          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, paused_until, retired_at, deleted_at, last_ts) VALUES ('order', 'tenant', '_singleton', 1, 1, 'clean', '{}', 'active', NULL, NULL, NULL, 1000)",
        );
      });
      const budgetBefore = query<{ turn_budget: number }>(fx, "SELECT turn_budget FROM permits WHERE id = ?", [fx.permitId])[0]
        ?.turn_budget;
      const result = commitTurnFaultPlan(
        fx.store,
        faultPlan(fx, {
          quarantineCell: { cellType: "order", scopeKey: "tenant", partitionKey: "_singleton" },
          revokePermitId: fx.permitId,
          refundBudgetPermitIds: [fx.permitId],
        }),
      );
      expect(result).toEqual({ claimed: 1, committed: 0, failed: 1 });
      expect(query<{ status: string }>(fx, "SELECT status FROM cells WHERE cell_type = 'order'")[0]?.status).toBe("quarantined");
      expect(query<{ status: string; deliver_at: number }>(fx, "SELECT status, deliver_at FROM signals WHERE id = 'sig_main'")[0]).toEqual({
        status: "cancelled_revoked",
        deliver_at: 9000,
      });
      expect(query<{ status: string }>(fx, "SELECT status FROM signals WHERE id = 'sig_queued'")[0]?.status).toBe("cancelled_revoked");
      const permit = query<{ revoked_at: number | null; turn_budget: number }>(
        fx,
        "SELECT revoked_at, turn_budget FROM permits WHERE id = ?",
        [fx.permitId],
      )[0];
      expect(permit?.revoked_at).toBe(2000);
      expect(permit?.turn_budget).toBe((budgetBefore ?? 0) + 1);
    } finally {
      closeFixture(fx);
    }
  });
  test("dlq fault detaches and journals; non-leased is no-op", () => {
    const fx = makeFixture();
    try {
      insertSignal(fx, "sig_main", "leased");
      const result = commitTurnFaultPlan(fx.store, faultPlan(fx, { nextSignalStatus: "dlq", nextDeliverAt: 2000 }));
      expect(result).toEqual({ claimed: 1, committed: 0, failed: 1 });
      expect(query<{ status: string }>(fx, "SELECT status FROM signals WHERE id = 'sig_main'")[0]?.status).toBe("dlq");
      insertSignal(fx, "sig_other", "queued");
      expect(commitTurnFaultPlan(fx.store, faultPlan(fx, { signalId: "sig_other" }))).toEqual({ claimed: 0, committed: 0, failed: 0 });
    } finally {
      closeFixture(fx);
    }
  });
});

const signalRow = (fx: Fixture, id: string, target: string): SignalRow => ({
  id,
  target,
  target_cell: null,
  partition_key: null,
  payload_ref: JSON.stringify({ total: 1 }),
  permit_id: fx.permitId,
  root_id: fx.permitId,
  scope_key: "tenant",
  corr_id: `corr_${id}`,
  causation_id: null,
  cancel_key: null,
  deliver_at: 1000,
  idempotency_key: `idem_${id}`,
  priority: "WORK",
  schema_ver: 1,
  precondition_json: null,
  taint: "clean",
  attempts: 0,
  leased_until: null,
  status: "leased",
  audit_meta_json: null,
});

const insertOutbox = (fx: Fixture, id: string, status: string, replyTo: string): void => {
  insertSignal(fx, `sig_${id}`, "committed");
  withEngineDb(fx.store, "rw", (db) => {
    db.run(
      "INSERT INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, leased_until, created_at) VALUES (?, ?, ?, 'probe', 'echo', 'tenant', '{}', ?, ?, 1000, 1, ?, 999999, 1000)",
      [id, `sig_${id}`, fx.permitId, replyTo, `key_${id}`, status],
    );
  });
};

describe("io probe staging and outbox settle", () => {
  test("stageIoProbeOutbox commits signal, stages outbox, journals", () => {
    const fx = makeFixture();
    try {
      insertSignal(fx, "sig_probe", "leased", { target: "io.probe.echo" });
      const result = stageIoProbeOutbox(fx.store, signalRow(fx, "sig_probe", "io.probe.echo"), 5000);
      expect(result).toEqual({ claimed: 1, committed: 1, failed: 0 });
      expect(query<{ status: string }>(fx, "SELECT status FROM signals WHERE id = 'sig_probe'")[0]?.status).toBe("committed");
      const outbox = query<{ resource_id: string; op: string; status: string }>(fx, "SELECT resource_id, op, status FROM io_outbox");
      expect(outbox).toEqual([{ resource_id: "probe", op: "echo", status: "pending" }]);
      expect(query(fx, "SELECT seq FROM journal WHERE signal_id = 'sig_probe'").length).toBe(1);
      expect(() => stageIoProbeOutbox(fx.store, signalRow(fx, "sig_bad", "order.create"), 5000)).toThrow("invalid io probe target");
    } finally {
      closeFixture(fx);
    }
  });
  test("reconcile ambiguous ok with reply, failed without reply, missing row", () => {
    const fx = makeFixture();
    try {
      insertOutbox(fx, "io_amb1", "ambiguous", "order.create");
      const ok = reconcileAmbiguousIoRow(fx.store, { io_id: "io_amb1", resolution: "ok" }, { ok: true, data: { total: 9 } }, 6000);
      expect(ok).toBe(true);
      expect(query<{ status: string }>(fx, "SELECT status FROM io_outbox WHERE id = 'io_amb1'")[0]?.status).toBe("done");
      expect(query(fx, "SELECT id FROM signals WHERE target = 'order.create' AND status = 'queued'").length).toBeGreaterThan(0);
      insertOutbox(fx, "io_amb2", "ambiguous", "");
      const failed = reconcileAmbiguousIoRow(
        fx.store,
        { io_id: "io_amb2", resolution: "fail" },
        { ok: false, error_code: "E_IO_UPSTREAM" },
        6000,
      );
      expect(failed).toBe(true);
      expect(query<{ status: string }>(fx, "SELECT status FROM io_outbox WHERE id = 'io_amb2'")[0]?.status).toBe("failed");
      expect(reconcileAmbiguousIoRow(fx.store, { io_id: "io_missing", resolution: "ok" }, { ok: true, data: null }, 6000)).toBe(false);
    } finally {
      closeFixture(fx);
    }
  });
  test("settle scenario item ambiguous with reply, done without, missing throws", () => {
    const fx = makeFixture();
    try {
      insertOutbox(fx, "io_s1", "in_flight", "order.create");
      settleScenarioOutboxItem(fx.store, "io_s1", "ambiguous", { ok: true, data: { total: 2 } }, 7000);
      expect(query<{ status: string }>(fx, "SELECT status FROM io_outbox WHERE id = 'io_s1'")[0]?.status).toBe("ambiguous");
      insertOutbox(fx, "io_s2", "in_flight", "");
      settleScenarioOutboxItem(fx.store, "io_s2", "done", null, 7000);
      expect(query<{ status: string }>(fx, "SELECT status FROM io_outbox WHERE id = 'io_s2'")[0]?.status).toBe("done");
      expect(() => settleScenarioOutboxItem(fx.store, "io_missing", "done", null, 7000)).toThrow("not found");
    } finally {
      closeFixture(fx);
    }
  });
  test("markIoOutboxResult settles through server path", () => {
    const fx = makeFixture();
    try {
      insertOutbox(fx, "io_m1", "in_flight", "order.create");
      markIoOutboxResult(fx.store, "io_m1", { status: "done", http_status: 200, reply_payload: { ok: true, data: { total: 3 } } }, 8000, {
        attempts: 1,
        leased_until: 999999,
      });
      const status = query<{ status: string }>(fx, "SELECT status FROM io_outbox WHERE id = 'io_m1'")[0]?.status;
      expect(["done", "settled"]).toContain(status ?? "missing");
    } finally {
      closeFixture(fx);
    }
  });
});
