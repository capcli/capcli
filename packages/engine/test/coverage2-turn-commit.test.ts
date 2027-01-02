import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SqlScalar } from "@capcli/runtime";
import type { EngineStore, TurnCommitPlan, TurnFaultPlan } from "../src/engine.types.js";
import { initRuntimeMeta, openEngineStore } from "../src/instance.wire.js";
import {
  commitTurnFaultPlan,
  commitTurnPlan,
  markIoOutboxResult,
  reconcileAmbiguousIoRow,
  settleScenarioOutboxItem,
  stageIoProbeOutbox,
} from "../src/outbox.wire.js";
import { grantPermit } from "../src/permit.wire.js";
import type { JournalInsert, SignalInsert, SignalRow } from "../src/store-rows.types.js";
import { withReadonlyViewDb, withStoreDb } from "../src/store.wire.js";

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
  readonly permit_id: string;
}

const makeFixture = (): Fixture => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-cov2tc-"));
  const store = openEngineStore(join(dir, "private", "capcli.db"), { kind: "bootstrap" });
  initRuntimeMeta(store, "inst_cov2tc", CONFIG);
  const grant = grantPermit(store, {
    root_id: "root",
    principal: "human",
    taint: "clean",
    scope_key: "tenant",
    rights: ["*"],
    turn_budget: 100,
  });
  return { store, dir, permit_id: grant.permit_id };
};

const closeFixture = (fx: Fixture): void => {
  fx.store.close();
  rmSync(fx.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
};

const query = <T>(fx: Fixture, sql: string, params: SqlScalar[] = []): T[] =>
  withReadonlyViewDb(fx.store, (db) => [...db.all<T>(sql, params)]);

const insertSignal = (
  fx: Fixture,
  id: string,
  status: string,
  over: { target?: string; cancelKey?: string | null; corr_id?: string } = {},
): void => {
  withStoreDb(fx.store, "rw", (db) => {
    db.run(
      `INSERT INTO signals (id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, cancel_key,
        deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json, partition_key)
       VALUES (?, ?, NULL, '{}', ?, ?, 'tenant', ?, NULL, ?, 1000, ?, 'WORK', 1, NULL, 'clean', 0, NULL, ?, NULL, NULL)`,
      [
        id,
        over.target ?? "order.create",
        fx.permit_id,
        fx.permit_id,
        over.corr_id ?? `corr_${id}`,
        over.cancelKey ?? null,
        `idem_${id}`,
        status,
      ],
    );
  });
};

const journal_row = (fx: Fixture, signal_id: string, outcome: JournalInsert["outcome"] = "committed"): JournalInsert => ({
  turn_id: `turn_${signal_id}`,
  signal_id: signal_id,
  corr_id: `corr_${signal_id}`,
  target: "order.create",
  cell_type: "order",
  partition_key: "_singleton",
  scope_key: "tenant",
  permit_id: fx.permit_id,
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
  permit_id: fx.permit_id,
  root_id: fx.permit_id,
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
  post_state_json: null,
  signal_id: "sig_main",
  terminal_status: "committed",
  cancel_target_prefix: "order.",
  cell_write: null,
  cancel_matches: [],
  child_signals: [],
  io_outbox_items: [],
  journal_row: journal_row(fx, "sig_main"),
  ...over,
});

describe("commitTurnPlan", () => {
  test("set write with child, io item, cancel matches and journal commit_seq", () => {
    const fx = makeFixture();
    try {
      insertSignal(fx, "sig_main", "leased");
      insertSignal(fx, "sig_cancel_key", "queued", { cancelKey: "ck1" });
      insertSignal(fx, "sig_cancel_corr", "queued", { corr_id: "corrX" });
      insertSignal(fx, "sig_keep", "queued", { cancelKey: "ck2", target: "other.create" });
      const result = commitTurnPlan(
        fx.store,
        commitPlan(fx, {
          post_state_json: JSON.stringify({ total: 5, status: "open" }),
          cell_write: {
            cell_type: "order",
            scope_key: "tenant",
            partition_key: "_singleton",
            mode: "set",
            next_json_state: JSON.stringify({ total: 5, status: "open" }),
            next_taint: "clean",
            next_epoch: 1,
            schema_ver: 1,
            last_ts: 2000,
          },
          cancel_matches: [
            { match_kind: "cancel_key", match_value: "ck1" },
            { match_kind: "corr_id", match_value: "corrX" },
          ],
          child_signals: [childSignal(fx, "sig_child")],
          io_outbox_items: [
            {
              id: "io_1",
              signal_id: "sig_main",
              permit_id: fx.permit_id,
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
          post_state_json: JSON.stringify({ total: 1 }),
          cell_write: {
            cell_type: "order",
            scope_key: "tenant",
            partition_key: "_singleton",
            mode: "set",
            next_json_state: JSON.stringify({ total: 1 }),
            next_taint: "clean",
            next_epoch: 1,
            schema_ver: 1,
            last_ts: 2000,
          },
        }),
      );
      insertSignal(fx, "sig_del", "leased");
      const result = commitTurnPlan(
        fx.store,
        commitPlan(fx, {
          signal_id: "sig_del",
          terminal_status: "dlq",
          journal_row: journal_row(fx, "sig_del", "dlq"),
          cell_write: {
            cell_type: "order",
            scope_key: "tenant",
            partition_key: "_singleton",
            mode: "delete",
            next_json_state: null,
            next_taint: "clean",
            next_epoch: 2,
            schema_ver: 1,
            last_ts: 3000,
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
    signal_id: "sig_main",
    next_signal_status: "queued",
    next_deliver_at: 9000,
    quarantine_cell: null,
    revoke_permit_id: null,
    refund_budget_permit_ids: [],
    pause_engine_dispatch: false,
    journal_row: journal_row(fx, "sig_main", "cell_fault"),
    ...over,
  });
  test("quarantine, revoke, refund and requeue", () => {
    const fx = makeFixture();
    try {
      insertSignal(fx, "sig_main", "leased");
      insertSignal(fx, "sig_queued", "queued");
      withStoreDb(fx.store, "rw", (db) => {
        db.run(
          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, paused_until, retired_at, deleted_at, last_ts) VALUES ('order', 'tenant', '_singleton', 1, 1, 'clean', '{}', 'active', NULL, NULL, NULL, 1000)",
        );
      });
      const budgetBefore = query<{ turn_budget: number }>(fx, "SELECT turn_budget FROM permits WHERE id = ?", [fx.permit_id])[0]
        ?.turn_budget;
      const result = commitTurnFaultPlan(
        fx.store,
        faultPlan(fx, {
          quarantine_cell: { cell_type: "order", scope_key: "tenant", partition_key: "_singleton" },
          revoke_permit_id: fx.permit_id,
          refund_budget_permit_ids: [fx.permit_id],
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
        [fx.permit_id],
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
      const result = commitTurnFaultPlan(fx.store, faultPlan(fx, { next_signal_status: "dlq", next_deliver_at: 2000 }));
      expect(result).toEqual({ claimed: 1, committed: 0, failed: 1 });
      expect(query<{ status: string }>(fx, "SELECT status FROM signals WHERE id = 'sig_main'")[0]?.status).toBe("dlq");
      insertSignal(fx, "sig_other", "queued");
      expect(commitTurnFaultPlan(fx.store, faultPlan(fx, { signal_id: "sig_other" }))).toEqual({ claimed: 0, committed: 0, failed: 0 });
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
  permit_id: fx.permit_id,
  root_id: fx.permit_id,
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
  withStoreDb(fx.store, "rw", (db) => {
    db.run(
      "INSERT INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, leased_until, created_at) VALUES (?, ?, ?, 'probe', 'echo', 'tenant', '{}', ?, ?, 1000, 1, ?, 999999, 1000)",
      [id, `sig_${id}`, fx.permit_id, replyTo, `key_${id}`, status],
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
