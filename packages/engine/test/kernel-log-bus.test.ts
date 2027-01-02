import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CapcliDomainError,
  DiagCode,
  type QueryRouteRequest,
  type ServerConfig,
  isKernelRightCore,
  matchPermitRightCore,
  utf8Bytes,
} from "@capcli/protocol";
import { zstdCompressBytes } from "@capcli/runtime";
import { assertServerDataDirCore } from "../src/bus-launch.core.js";

import { createKernelBus } from "../src/bus.wire.js";
import type { EngineStore } from "../src/engine.types.js";
import { parseRuntimeInstanceConfigCore } from "../src/instance-config.wire.js";
import { initRuntimeMeta, openEngineStore } from "../src/instance.wire.js";
import { insertJournalInTxn } from "../src/journal.wire.js";
import { handleLogSnapshot, handleLogTail } from "../src/log.wire.js";
import { waitForCondition } from "../src/log.wire.js";
import { claimOutboxLeases, settleOutbox } from "../src/outbox.wire.js";
import { grantPermit, recordDenialAndCheckThrash } from "../src/permit.wire.js";
import { formatAmzDateCore } from "../src/s3.core.js";
import type { JournalInsert } from "../src/store-rows.types.js";
import { bumpMutationSeq, inImmediateTxn, withReadonlyViewDb } from "../src/store.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-kernel-"));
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
  initRuntimeMeta(store, "inst_kernel", CONFIG);
  return store;
};
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? err.diagnostic.code : `RAW:${err instanceof Error ? err.message : String(err)}`;
  }
};
const journal_row = (over: Partial<JournalInsert>): JournalInsert => ({
  turn_id: "turn_1",
  signal_id: "sig_1",
  corr_id: "corr_1",
  target: "order.go",
  cell_type: "order",
  partition_key: "ord_1",
  scope_key: "tenant",
  permit_id: "perm_1",
  audit_meta_json: null,
  input_json: "{}",
  pre_state_json: null,
  prefetched_json: null,
  ctx_ts: 1_000,
  outcome: "committed",
  duration_ms: 1,
  attempts: 1,
  budget_spent: 1,
  error_code: null,
  state_diff_json: null,
  effects_json: "[]",
  logs_json: "[]",
  ingest_ts: 1_000,
  ...over,
});
const commitCell = (store: EngineStore, over: Partial<JournalInsert>, postState: string | null): number =>
  inImmediateTxn(store, (db) => {
    const seq = bumpMutationSeq(db, "state");
    const row = journal_row(over);
    insertJournalInTxn(db, {
      ...row,
      commit_seq: seq,
      post_state_zst: postState === null ? null : zstdCompressBytes(utf8Bytes(postState)),
    });
    db.run(
      "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, deleted_at, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(cell_type, scope_key, partition_key) DO UPDATE SET schema_ver=excluded.schema_ver, state_epoch=excluded.state_epoch, taint=excluded.taint, json_state=excluded.json_state, status=excluded.status, deleted_at=excluded.deleted_at, last_ts=excluded.last_ts",
      [
        row.cell_type,
        row.scope_key,
        row.partition_key,
        row.schema_ver ?? 1,
        row.state_epoch ?? 1,
        row.taint ?? "clean",
        postState ?? "{}",
        row.deleted_at != null ? "deleted" : "active",
        row.deleted_at ?? null,
        row.ctx_ts,
      ],
    );
    return seq;
  });

describe("log snapshot/tail changefeed", () => {
  test("tail high_water advances on zero matches; snapshot state vs history; bundle_changed in tail", () => {
    const store = openStore(makeDir());
    try {
      const s1 = commitCell(store, { turn_id: "t1" }, JSON.stringify({ total: 1 }));
      const s2 = commitCell(store, { turn_id: "t2" }, JSON.stringify({ total: 2 }));
      const s3 = inImmediateTxn(store, (db) => {
        const seq = bumpMutationSeq(db, "state");
        insertJournalInTxn(db, {
          ...journal_row({}),
          turn_id: `bundle_changed_${seq}`,
          signal_id: "",
          corr_id: "",
          target: "bundle.changed",
          cell_type: "",
          partition_key: "",
          scope_key: "",
          permit_id: "",
          ctx_ts: 2_000,
          ingest_ts: 2_000,
          state_diff_json: JSON.stringify({
            from_sha: "a".repeat(64),
            to_sha: "b".repeat(64),
            direction: "forward",
            schema_hash: "c".repeat(64),
          }),
          commit_seq: seq,
          state_epoch: 0,
        });
        return seq;
      });
      expect([s1, s2, s3]).toEqual([1, 2, 3]);

      const zero = handleLogTail(store, { after_seq: 0, limit: 10, outcomes: ["expired"], mode: "state" });
      expect(zero.entries).toEqual([]);
      expect(zero.high_water_commit_seq).toBe(3);

      const tail = handleLogTail(store, { after_seq: 1, limit: 10, mode: "state" });
      expect(tail.high_water_commit_seq).toBe(3);
      expect(tail.entries.map((e) => e.kind)).toEqual(["row", "bundle_changed"]);
      const bundle = tail.entries[1];
      if (bundle?.kind !== "bundle_changed") throw new Error("expected bundle_changed entry");
      expect(bundle.direction).toBe("forward");
      expect(bundle.to_sha).toBe("b".repeat(64));

      const state = handleLogSnapshot(store, { mode: "state" });
      expect(state.snapshot_commit_seq).toBe(3);
      expect(state.entries).toHaveLength(1);
      expect(state.entries[0]?.post_state).toEqual({ total: 2 });
      const history = handleLogSnapshot(store, { mode: "history" });
      expect(history.entries).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  test("cursor expired for future and pruned cursors, live at retention floor", () => {
    const store = openStore(makeDir());
    try {
      commitCell(store, { turn_id: "t1" }, "{}");
      commitCell(store, { turn_id: "t2" }, "{}");
      commitCell(store, { turn_id: "t3" }, "{}");
      inImmediateTxn(store, (db) => db.run("DELETE FROM journal WHERE commit_seq < 3"));
      expect(codeOf(() => handleLogTail(store, { after_seq: 1, limit: 10, mode: "state" }))).toBe(DiagCode.E_CURSOR_EXPIRED);
      expect(codeOf(() => handleLogTail(store, { after_seq: 99, limit: 10, mode: "state" }))).toBe(DiagCode.E_CURSOR_EXPIRED);
      const live = handleLogTail(store, { after_seq: 2, limit: 10, mode: "state" });
      expect(live.entries).toHaveLength(1);
      expect(live.high_water_commit_seq).toBe(3);
      const fromStart = handleLogTail(store, { after_seq: 0, limit: 10, mode: "state" });
      expect(fromStart.entries).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("deleted cell snapshot entry carries null post_state and deleted_at", () => {
    const store = openStore(makeDir());
    try {
      commitCell(store, { turn_id: "t1" }, JSON.stringify({ total: 1 }));
      commitCell(store, { turn_id: "t2", deleted_at: 5_000 }, null);
      const state = handleLogSnapshot(store, { mode: "state" });
      expect(state.entries).toHaveLength(1);
      expect(state.entries[0]?.post_state).toBeNull();
      expect(state.entries[0]?.deleted_at).toBe(5_000);
    } finally {
      store.close();
    }
  });

  test("state snapshot reads cells after journal rows are archived away", () => {
    const store = openStore(makeDir());
    try {
      commitCell(store, { turn_id: "t1", ctx_ts: 7_000 }, JSON.stringify({ total: 9 }));
      inImmediateTxn(store, (db) => db.run("DELETE FROM journal"));
      const state = handleLogSnapshot(store, { mode: "state" });
      expect(state.snapshot_commit_seq).toBe(1);
      expect(state.entries).toHaveLength(1);
      expect(state.entries[0]).toMatchObject({
        commit_seq: 1,
        seq: 1,
        cell_type: "order",
        scope_key: "tenant",
        partition_key: "ord_1",
        ctx_ts: 7_000,
        deleted_at: null,
        post_state: { total: 9 },
      });
      expect(handleLogSnapshot(store, { mode: "state", cell_types: ["other"] }).entries).toEqual([]);
      expect(handleLogSnapshot(store, { mode: "state", scope_keys: ["other"] }).entries).toEqual([]);
      expect(handleLogSnapshot(store, { mode: "history" }).entries).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("outbox claim/settle kernel side", () => {
  const seedOutbox = (store: EngineStore, permit_id: string, now: number): void => {
    inImmediateTxn(store, (db) => {
      db.run(
        "INSERT INTO signals (id,target,payload_ref,permit_id,root_id,scope_key,corr_id,idempotency_key,priority,schema_ver,taint,attempts,status,partition_key,deliver_at) VALUES ('sig1','io.probe.echo','{}',?,'root','tenant','corr1','idem1','WORK',1,'clean',0,'queued','',?)",
        [permit_id, now],
      );
      db.run(
        "INSERT INTO io_outbox (id,signal_id,permit_id,resource_id,op,scope_key,req_json,reply_to,idempotency_key,deliver_at,attempts,status,created_at) VALUES ('out1','sig1',?,'probe','echo','tenant','{\"id\":\"hello\"}','','idem1',?,0,'pending',?)",
        [permit_id, now, now],
      );
    });
  };
  const grant = (store: EngineStore): string =>
    grantPermit(store, { root_id: "root", principal: "human", taint: "clean", scope_key: "tenant", rights: ["*"], turn_budget: 100 })
      .permit_id;

  test("claim leases without permit id; quota skips; at_most_once flush precedes claim commit", async () => {
    const store = openStore(makeDir());
    try {
      const now = 1_700_000_000_000;
      seedOutbox(store, grant(store), now);
      const quotaSkipped = await claimOutboxLeases(store, ["probe"], 10, now, {
        rateLimitOf: () => ({ calls_per_min: 1, calls_per_month: 100 }),
      });
      expect(quotaSkipped).toEqual([]);
      const statusesDuringFlush: string[] = [];
      const leases = await claimOutboxLeases(store, ["probe"], 10, now, {
        deliveryOf: () => "at_most_once",
        flushMirror: async () => {
          statusesDuringFlush.push(
            withReadonlyViewDb(store, (db) => db.get<{ status: string }>("SELECT status FROM io_outbox WHERE id = 'out1'"))?.status ??
              "missing",
          );
        },
      });
      expect(statusesDuringFlush).toEqual(["pending", "in_flight"]);
      expect(leases).toHaveLength(1);
      expect(leases[0]?.io_id).toBe("out1");
      expect(leases[0]?.request).toEqual({ id: "hello" });
      expect(JSON.stringify(leases[0]).includes("permit")).toBe(false);
      const again = await claimOutboxLeases(store, ["probe"], 10, now);
      expect(again).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("E_SECRET_LEAK settle revokes owning permit; unknown row settles false", async () => {
    const store = openStore(makeDir());
    try {
      const now = 1_700_000_000_000;
      const permit_id = grant(store);
      seedOutbox(store, permit_id, now);
      const leases = await claimOutboxLeases(store, ["probe"], 10, now);
      const generation = { attempts: leases[0]?.attempts ?? 0, leased_until: leases[0]?.leased_until ?? 0 };
      expect(settleOutbox(store, { io_id: "nope", status: "done", ...generation }, now)).toBe(false);
      expect(
        settleOutbox(
          store,
          {
            io_id: "out1",
            status: "failed",
            error_code: DiagCode.E_SECRET_LEAK,
            attempts: generation.attempts + 1,
            leased_until: generation.leased_until,
          },
          now + 1,
        ),
      ).toBe(false);
      expect(settleOutbox(store, { io_id: "out1", status: "failed", error_code: DiagCode.E_SECRET_LEAK, ...generation }, now + 1)).toBe(
        true,
      );
      const row = withReadonlyViewDb(store, (db) => ({
        outbox: db.get<{ status: string; error_code: string | null }>("SELECT status, error_code FROM io_outbox WHERE id = 'out1'"),
        permit: db.get<{ revoked_at: number | null }>("SELECT revoked_at FROM permits WHERE id = ?", [permit_id]),
      }));
      expect(row.outbox).toEqual({ status: "failed", error_code: DiagCode.E_SECRET_LEAK });
      expect(row.permit?.revoked_at).not.toBeNull();
    } finally {
      store.close();
    }
  });
});

describe("kernel bus rights, query route, containment", () => {
  const graphServer: ServerConfig = {
    id: "graph",
    kind: "view",
    data_dir: "private/servers/graph",
    read_after_write: true,
    max_restart_attempts: 3,
  };

  test("rights enforced per method and per claimed resource", async () => {
    const dir = makeDir();
    const store = openStore(dir);
    try {
      const bus = createKernelBus(store, { state_dir: dir, profile: "embedded", servers: [graphServer] });
      const denied = await bus.handle("log.tail", { after_seq: 0, limit: 1, mode: "state" }, { rights: [] }).then(
        () => "NO_ERROR",
        (err: unknown) => (err instanceof CapcliDomainError ? err.diagnostic.code : "RAW"),
      );
      expect(denied).toBe(DiagCode.E_PERMISSION_DENIED);
      const ok = await bus.handle("log.tail", { after_seq: 0, limit: 1, mode: "state" }, { rights: ["view:journal"] });
      expect(ok).toMatchObject({ entries: [], high_water_commit_seq: 0 });
      const claimDenied = await bus
        .handle("outbox.claim", { resource_ids: ["probe", "other"], limit: 1 }, { rights: ["outbox:claim:probe"] })
        .then(
          () => "NO_ERROR",
          (err: unknown) => (err instanceof CapcliDomainError ? err.diagnostic.code : "RAW"),
        );
      expect(claimDenied).toBe(DiagCode.E_PERMISSION_DENIED);
      const ioKind = await bus.handle("outbox.claim", { resource_ids: ["probe"], limit: 1 }, { serverId: "graph" }).then(
        () => "NO_ERROR",
        (err: unknown) => (err instanceof CapcliDomainError ? err.diagnostic.code : "RAW"),
      );
      expect(ioKind).toBe(DiagCode.E_PERMISSION_DENIED);
    } finally {
      store.close();
    }
  });

  test("query.route propagates min_commit_seq, rejects taint, unknown provider is E_IO_UPSTREAM", async () => {
    const dir = makeDir();
    const store = openStore(dir);
    try {
      commitCell(store, { turn_id: "t1" }, "{}");
      const bus = createKernelBus(store, { state_dir: dir, profile: "embedded", servers: [graphServer] });
      const seen: { req: QueryRouteRequest | null } = { req: null };
      bus.registerEmbedded("graph", {
        "query.route": async (req) => {
          seen.req = req;
          return { items: [{ id: "n1" }], pagination: { has_more: false, next_cursor: null }, read_epoch: 1, taint: "clean" };
        },
      });
      const result = await bus.queryRoute({ provider: "graph", view: "nodes", scope_key: "tenant", params: {} });
      expect(result.read_epoch).toBe(1);
      expect(seen.req?.min_commit_seq).toBe(1);

      bus.registerEmbedded("graph", {
        "query.route": async () => ({
          items: [],
          pagination: { has_more: false, next_cursor: null },
          read_epoch: 1,
          taint: "untrusted",
        }),
      });
      const taint = await bus.queryRoute({ provider: "graph", view: "nodes", scope_key: "tenant", params: {}, max_taint: "clean" }).then(
        () => "NO_ERROR",
        (err: unknown) => (err instanceof CapcliDomainError ? err.diagnostic.code : "RAW"),
      );
      expect(taint).toBe(DiagCode.E_TAINT_REJECTED);

      const unknown = await bus.queryRoute({ provider: "ghost", view: "nodes", scope_key: "tenant", params: {} }).then(
        () => "NO_ERROR",
        (err: unknown) => (err instanceof CapcliDomainError ? err.diagnostic.code : "RAW"),
      );
      expect(unknown).toBe(DiagCode.E_IO_UPSTREAM);

      bus.registerEmbedded("graph", {
        "query.route": async () => {
          throw new Error("boom");
        },
      });
      const upstream = await bus.queryRoute({ provider: "graph", view: "nodes", scope_key: "tenant", params: {} }).then(
        () => "NO_ERROR",
        (err: unknown) => (err instanceof CapcliDomainError ? err.diagnostic.code : "RAW"),
      );
      expect(upstream).toBe(DiagCode.E_IO_UPSTREAM);
    } finally {
      store.close();
    }
  });

  test("data_dir containment law and symlinked component rejection at start", async () => {
    expect(assertServerDataDirCore("graph", "private/servers/graph")).toEqual(["private", "servers", "graph"]);
    expect(codeOf(() => assertServerDataDirCore("graph", "private/servers/graph/data"))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    for (const bad of [
      "",
      "/abs",
      "../escape",
      "private/servers/other",
      "private/servers/graph/../x",
      "private\\servers\\graph",
      ".",
      "data",
    ])
      expect(codeOf(() => assertServerDataDirCore("graph", bad))).toBe(DiagCode.E_CONTRACT_VIOLATION);

    const dir = makeDir();
    const store = openStore(dir);
    try {
      mkdirSync(join(dir, "private", "servers"), { recursive: true });
      const outside = makeDir();
      symlinkSync(outside, join(dir, "private", "servers", "graph"), "junction");
      const bus = createKernelBus(store, { state_dir: dir, profile: "embedded", servers: [graphServer] });
      bus.registerEmbedded("graph", {});
      const started = await bus.start().then(
        () => "NO_ERROR",
        (err: unknown) =>
          err instanceof CapcliDomainError ? err.diagnostic.code : `RAW:${err instanceof Error ? err.message : String(err)}`,
      );
      expect(started).toBe(DiagCode.E_CONTRACT_VIOLATION);
      await bus.stop();
    } finally {
      store.close();
    }
  });
});

describe("instance config profile/servers and kernel rights", () => {
  const base = {
    env: "sim",
    mirror_sync: false,
    topology_mode: "standalone",
    journal_archive_mode: "disabled",
    sim: { mode: "mock" },
    endpoints: {},
    vault: { backend: "plaintext" },
    max_workers: 2,
  };
  test("profile and servers required; isolated bin needs valid sha; duplicates rejected", () => {
    expect(codeOf(() => parseRuntimeInstanceConfigCore(JSON.stringify(base)))).toBe(DiagCode.E_SCHEMA_DRIFT);
    const good = parseRuntimeInstanceConfigCore(
      JSON.stringify({
        ...base,
        profile: "isolated",
        servers: [
          {
            id: "graph",
            kind: "view",
            bin: "private/extensions/graph/entry.js",
            bin_sha256: "a".repeat(64),
            data_dir: "private/servers/graph",
            read_after_write: true,
            max_restart_attempts: 3,
          },
        ],
      }),
    );
    expect(good.profile).toBe("isolated");
    expect(good.servers[0]?.id).toBe("graph");
    const noSha = {
      ...base,
      profile: "isolated",
      servers: [
        {
          id: "graph",
          kind: "view",
          bin: "private/extensions/graph/entry.js",
          data_dir: "private/servers/graph",
          read_after_write: true,
          max_restart_attempts: 1,
        },
      ],
    };
    expect(codeOf(() => parseRuntimeInstanceConfigCore(JSON.stringify(noSha)))).toBe(DiagCode.E_SCHEMA_DRIFT);
    const dup = {
      ...base,
      profile: "embedded",
      servers: [
        { id: "io", kind: "io", data_dir: "private/servers/io", read_after_write: false, max_restart_attempts: 1 },
        { id: "io", kind: "io", data_dir: "private/servers/io", read_after_write: false, max_restart_attempts: 1 },
      ],
    };
    expect(codeOf(() => parseRuntimeInstanceConfigCore(JSON.stringify(dup)))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });

  test("kernel rights recognized and matched exactly", () => {
    for (const right of ["view:journal", "view:graph.nodes", "outbox:claim:probe"]) expect(isKernelRightCore(right)).toBe(true);
    expect(isKernelRightCore("cell:order.go")).toBe(false);
    expect(matchPermitRightCore(["view:graph.nodes"], "view:graph.nodes")).toBe(true);
    expect(matchPermitRightCore(["view:graph.nodes"], "view:graph.edges")).toBe(false);
    expect(matchPermitRightCore(["outbox:claim:*"], "outbox:claim:probe")).toBe(true);
  });
});

describe("dedup-6 adversarial", () => {
  test("formatAmzDateCore epoch, pre-epoch, leap", () => {
    expect(formatAmzDateCore(0)).toBe("19700101T000000Z");
    expect(formatAmzDateCore(-1)).toBe("19691231T235959Z");
    expect(formatAmzDateCore(1709210096789)).toBe("20240229T123456Z");
  });

  test("corrupt post_state_zst skipped under clean max_taint, throws unfiltered", () => {
    const store = openStore(makeDir());
    try {
      commitCell(store, { turn_id: "t1", taint: "untrusted" }, JSON.stringify({ total: 1 }));
      inImmediateTxn(store, (db) => db.run("UPDATE journal SET post_state_zst = X'00FF00FF'"));
      const tail = handleLogTail(store, { after_seq: 0, limit: 10, mode: "state", max_taint: "clean" });
      expect(tail.entries).toHaveLength(1);
      expect(tail.entries[0]?.kind).toBe("row");
      const history = handleLogSnapshot(store, { mode: "history", max_taint: "clean" });
      expect(history.entries).toEqual([]);
      expect(() => handleLogTail(store, { after_seq: 0, limit: 10, mode: "state" })).toThrow();
    } finally {
      store.close();
    }
  });

  test("waitForCondition immediate, deadline null, commit wake", async () => {
    const store = openStore(makeDir());
    try {
      expect(await waitForCondition(store, () => 7, 10)).toBe(7);
      expect(await waitForCondition(store, () => null, 30)).toBeNull();
      let ready = false;
      const pending = waitForCondition(store, () => (ready ? "yes" : null), 5_000);
      ready = true;
      inImmediateTxn(store, (db) => bumpMutationSeq(db, "meta"));
      expect(await pending).toBe("yes");
    } finally {
      store.close();
    }
  });

  test("thrash blocks at cutoff with paused_until", () => {
    const store = openStore(makeDir());
    try {
      const granted = grantPermit(store, {
        root_id: "root",
        principal: "human",
        taint: "clean",
        rights: ["cell:order.go"],
        scope_key: "tenant",
        turn_budget: 100,
      });
      let last = recordDenialAndCheckThrash(store, granted.permit_id, "order.go", DiagCode.E_CONTRACT_VIOLATION, 2_000);
      expect(last.blocked).toBe(false);
      for (let i = 0; i < 20 && !last.blocked; i += 1) {
        last = recordDenialAndCheckThrash(store, granted.permit_id, "order.go", DiagCode.E_CONTRACT_VIOLATION, 2_000);
      }
      expect(last.blocked).toBe(true);
      expect(last.paused_until).toBeGreaterThan(2_000);
    } finally {
      store.close();
    }
  });
});
