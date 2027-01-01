import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, DiagCode, canonicalizeJcs, utf8Bytes } from "@capcli/protocol";
import { matchesMetaTagsCore } from "@capcli/protocol";
import { hmacSha256Hex, zstdCompressBytes } from "@capcli/runtime";
import { planTurnCommitCore } from "../src/dispatch-commit.core.js";
import type { ClaimedTurnContext } from "../src/driver.types.js";
import { insertJournalInTxn } from "../src/journal.wire.js";
import { bundleChangedEntryCore } from "../src/log.core.js";
import { handleLogSnapshot, handleLogTail } from "../src/log.wire.js";
import { insertSignalInTxn } from "../src/signal-store.wire.js";
import { openEngineStore } from "../src/store-boot.wire.js";
import { bumpMutationSeq, inImmediateTxn, withReadonlyViewDb, withStoreDb } from "../src/store-txn.wire.js";
import type { EngineStore, JournalInsert, JournalRow, SignalRow } from "../src/store.types.js";
import { initRuntimeMeta } from "../src/store.wire.js";
import { commitTurnPlan } from "../src/turn-commit.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-fs-ext-log-"));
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
  initRuntimeMeta(store, "inst_fs_ext", CONFIG);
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
const journalRow = (over: Partial<JournalInsert>): JournalInsert => ({
  turn_id: "turn_1",
  signal_id: "sig_1",
  corr_id: "corr_1",
  target: "order.go",
  cell_type: "order",
  partition_key: "ord_1",
  scope_key: "tenant_a",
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
const commitCell = (store: EngineStore, over: Partial<JournalInsert>, journalPostState: string | null, cellJsonState?: string): number =>
  inImmediateTxn(store, (db) => {
    const seq = bumpMutationSeq(db, "state");
    const row = journalRow(over);
    insertJournalInTxn(db, {
      ...row,
      commit_seq: seq,
      post_state_zst: journalPostState === null ? null : zstdCompressBytes(utf8Bytes(journalPostState)),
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
        cellJsonState ?? journalPostState ?? "{}",
        row.deleted_at != null ? "deleted" : "active",
        row.deleted_at ?? null,
        row.ctx_ts,
      ],
    );
    return seq;
  });
const keyOf = (e: { cell_type: string; scope_key: string; partition_key: string }): string =>
  `${e.cell_type}/${e.scope_key}/${e.partition_key}`;

const bogusMaxTaint = (): "clean" => JSON.parse('"bogus"');

describe("fs-ext log.snapshot pagination", () => {
  test("limit drains state rows in key order without dup/omission; default page capped with pagination shape", () => {
    const store = openStore(makeDir());
    try {
      commitCell(store, { turn_id: "t1", partition_key: "ord_2" }, JSON.stringify({ n: 2 }));
      commitCell(store, { turn_id: "t2", cell_type: "note", target: "note.go", partition_key: "note_1" }, JSON.stringify({ n: 1 }));
      commitCell(store, { turn_id: "t3", partition_key: "ord_1" }, JSON.stringify({ n: 3 }));
      commitCell(store, { turn_id: "t4", scope_key: "tenant_b", partition_key: "ord_1" }, JSON.stringify({ n: 4 }));
      commitCell(store, { turn_id: "t5", partition_key: "ord_3" }, JSON.stringify({ n: 5 }));

      const legacy = handleLogSnapshot(store, { mode: "state", scope_keys: ["tenant_a"] });
      expect(Object.keys(legacy).sort()).toEqual(["bundle_sha", "entries", "has_more", "next_cursor", "snapshot_commit_seq"]);
      expect(legacy.has_more).toBe(false);
      expect(legacy.next_cursor).toBeNull();
      expect(legacy.entries.map(keyOf)).toEqual([
        "note/tenant_a/note_1",
        "order/tenant_a/ord_1",
        "order/tenant_a/ord_2",
        "order/tenant_a/ord_3",
      ]);

      const seen: string[] = [];
      let afterKey: string | undefined;
      const transitions: (readonly [boolean | undefined, boolean])[] = [];
      for (let page = 0; page < 5; page++) {
        const res = handleLogSnapshot(store, {
          mode: "state",
          scope_keys: ["tenant_a"],
          limit: 2,
          ...(afterKey !== undefined ? { after_key: afterKey } : {}),
        });
        seen.push(...res.entries.map(keyOf));
        transitions.push([res.has_more, res.next_cursor === null]);
        if (res.has_more !== true) break;
        if (typeof res.next_cursor !== "string") throw new Error("expected next_cursor string while has_more");
        afterKey = res.next_cursor;
      }
      expect(seen).toEqual(legacy.entries.map(keyOf));
      expect(new Set(seen).size).toBe(seen.length);
      expect(transitions).toEqual([
        [true, false],
        [false, true],
      ]);

      const exact = handleLogSnapshot(store, { mode: "state", scope_keys: ["tenant_a"], limit: 4 });
      expect(exact.entries).toHaveLength(4);
      expect(exact.has_more).toBe(false);
      expect(exact.next_cursor).toBeNull();
    } finally {
      store.close();
    }
  });

  test("history pagination key-orders collected entries and drains duplicate cell keys", () => {
    const store = openStore(makeDir());
    try {
      commitCell(store, { turn_id: "t1", partition_key: "ord_1" }, JSON.stringify({ n: 1 }));
      commitCell(store, { turn_id: "t2", cell_type: "note", target: "note.go", partition_key: "note_1" }, JSON.stringify({ n: 2 }));
      commitCell(store, { turn_id: "t3", partition_key: "ord_1" }, JSON.stringify({ n: 3 }));
      commitCell(store, { turn_id: "t4", partition_key: "ord_1" }, JSON.stringify({ n: 4 }));

      const legacy = handleLogSnapshot(store, { mode: "history", scope_keys: ["tenant_a"] });
      expect(legacy.entries.map((e) => e.commit_seq)).toEqual([2, 1, 3, 4]);
      expect(Object.keys(legacy).sort()).toEqual(["bundle_sha", "entries", "has_more", "next_cursor", "snapshot_commit_seq"]);

      const seen: number[] = [];
      let afterKey: string | undefined;
      for (let page = 0; page < 5; page++) {
        const res = handleLogSnapshot(store, {
          mode: "history",
          scope_keys: ["tenant_a"],
          limit: 2,
          ...(afterKey !== undefined ? { after_key: afterKey } : {}),
        });
        seen.push(...res.entries.map((e) => e.commit_seq));
        if (res.has_more !== true) break;
        if (typeof res.next_cursor !== "string") throw new Error("expected next_cursor string while has_more");
        afterKey = res.next_cursor;
      }
      expect(seen).toEqual([2, 1, 3, 4]);
      expect(new Set(seen).size).toBe(4);
    } finally {
      store.close();
    }
  });

  test("malformed after_key and invalid limit/max_taint rejected E_CONTRACT_VIOLATION", () => {
    const store = openStore(makeDir());
    try {
      commitCell(store, { turn_id: "t1" }, "{}");
      for (const bad of [
        "nope",
        "[]",
        '["order","tenant_a"]',
        '[ "order", "tenant_a", "ord_1", 1, 1 ]',
        '["order","tenant_a","ord_1",-1,1]',
        "",
      ])
        expect(codeOf(() => handleLogSnapshot(store, { mode: "state", limit: 2, after_key: bad }))).toBe(DiagCode.E_CONTRACT_VIOLATION);
      expect(codeOf(() => handleLogSnapshot(store, { mode: "state", after_key: "nope" }))).toBe(DiagCode.E_CONTRACT_VIOLATION);
      for (const limit of [0, -1, 1.5, Number.NaN, 10_001, Number.POSITIVE_INFINITY])
        expect(codeOf(() => handleLogSnapshot(store, { mode: "state", limit }))).toBe(DiagCode.E_CONTRACT_VIOLATION);
      expect(codeOf(() => handleLogSnapshot(store, { mode: "state", max_taint: bogusMaxTaint() }))).toBe(DiagCode.E_CONTRACT_VIOLATION);
      expect(codeOf(() => handleLogTail(store, { after_seq: 0, limit: 10, mode: "state", max_taint: bogusMaxTaint() }))).toBe(
        DiagCode.E_CONTRACT_VIOLATION,
      );
    } finally {
      store.close();
    }
  });
});

describe("fs-ext taint wall", () => {
  test("clean snapshot omits untrusted in both modes and paginates after filtering", () => {
    const store = openStore(makeDir());
    try {
      commitCell(store, { turn_id: "t1", partition_key: "ord_1" }, JSON.stringify({ n: 1 }));
      commitCell(store, { turn_id: "t2", partition_key: "ord_2", taint: "untrusted" }, JSON.stringify({ poison: "POISON_BYTES" }));
      commitCell(store, { turn_id: "t3", partition_key: "ord_3" }, JSON.stringify({ n: 3 }));

      for (const mode of ["state", "history"] as const) {
        const clean = handleLogSnapshot(store, { mode, scope_keys: ["tenant_a"], max_taint: "clean" });
        expect(clean.entries.map((e) => e.partition_key)).toEqual(["ord_1", "ord_3"]);
        expect(JSON.stringify(clean).includes("POISON_BYTES")).toBe(false);
        const full = handleLogSnapshot(store, { mode, scope_keys: ["tenant_a"], max_taint: "untrusted" });
        expect(full.entries).toHaveLength(3);
        const legacy = handleLogSnapshot(store, { mode, scope_keys: ["tenant_a"] });
        expect(legacy.entries).toHaveLength(3);
      }

      const page1 = handleLogSnapshot(store, { mode: "state", scope_keys: ["tenant_a"], max_taint: "clean", limit: 1 });
      expect(page1.entries.map((e) => e.partition_key)).toEqual(["ord_1"]);
      expect(page1.has_more).toBe(true);
      const page2 = handleLogSnapshot(store, {
        mode: "state",
        scope_keys: ["tenant_a"],
        max_taint: "clean",
        limit: 1,
        after_key: page1.next_cursor ?? undefined,
      });
      expect(page2.entries.map((e) => e.partition_key)).toEqual(["ord_3"]);
      expect(page2.has_more).toBe(false);
      expect(page2.next_cursor).toBeNull();
    } finally {
      store.close();
    }
  });

  test("clean tail emits untrusted eviction marker with zero payload bytes; bundle_changed unaffected", () => {
    const store = openStore(makeDir());
    try {
      commitCell(store, { turn_id: "t1", partition_key: "ord_1" }, JSON.stringify({ n: 1 }));
      commitCell(
        store,
        { turn_id: "t2", partition_key: "ord_1", taint: "untrusted", state_epoch: 2 },
        JSON.stringify({ poison: "POISON_BYTES" }),
      );
      inImmediateTxn(store, (db) => {
        const seq = bumpMutationSeq(db, "state");
        insertJournalInTxn(db, {
          ...journalRow({}),
          turn_id: `bundle_changed_${seq}`,
          signal_id: "",
          corr_id: "",
          target: "bundle.swap",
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
      });

      const clean = handleLogTail(store, { after_seq: 0, limit: 10, mode: "state", scope_keys: ["tenant_a"], max_taint: "clean" });
      expect(clean.entries.map((e) => e.kind)).toEqual(["row", "row", "bundle_changed"]);
      const marker = clean.entries[1];
      if (marker?.kind !== "row") throw new Error("expected row eviction marker");
      expect(marker).toMatchObject({
        commit_seq: 2,
        cell_type: "order",
        scope_key: "tenant_a",
        partition_key: "ord_1",
        taint: "untrusted",
        state_epoch: 2,
        deleted_at: null,
        post_state: null,
      });
      expect(JSON.stringify(clean).includes("POISON_BYTES")).toBe(false);

      const full = handleLogTail(store, { after_seq: 0, limit: 10, mode: "state", scope_keys: ["tenant_a"], max_taint: "untrusted" });
      const fullRow = full.entries[1];
      if (fullRow?.kind !== "row") throw new Error("expected full row");
      expect(fullRow.post_state).toEqual({ poison: "POISON_BYTES" });
      const legacy = handleLogTail(store, { after_seq: 0, limit: 10, mode: "state", scope_keys: ["tenant_a"] });
      expect(JSON.stringify(legacy).includes("POISON_BYTES")).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("fs-ext secret masking, tombstones, isolation, cursor expiry", () => {
  test("state snapshot redacts raw cells.json_state secret; tail/history carry persisted redaction", () => {
    const store = openStore(makeDir());
    try {
      const sha = "d".repeat(64);
      const registry = canonicalizeJcs({
        bundle_sha256: sha,
        limits: DEFAULT_SYSTEM_LIMITS,
        blobs: DEFAULT_SYSTEM_BLOBS,
        cells: {
          vault: {
            schema_ver: 1,
            concurrency: { mode: "singleton" },
            required_rights: [],
            state_schema: {
              kind: "object",
              properties: {
                name: { kind: "primitive", primitive: "string", meta: {} },
                api_key: { kind: "primitive", primitive: "string", meta: { secret: true } },
              },
              required: ["name", "api_key"],
              additional_properties: false,
              meta: {},
            },
            transitions: {},
            messages: {},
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
          [sha, registry],
        );
        db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [sha]);
      });
      commitCell(
        store,
        { turn_id: "t1", cell_type: "vault", target: "vault.go", partition_key: "_singleton" },
        JSON.stringify({ name: "main", api_key: "[REDACTED]" }),
        JSON.stringify({ name: "main", api_key: "RAW_SECRET_VALUE" }),
      );

      commitCell(
        store,
        { turn_id: "t2", cell_type: "ghost", target: "ghost.go", partition_key: "g1" },
        JSON.stringify({ api_key: "[REDACTED]" }),
        JSON.stringify({ api_key: "ORPHAN_SECRET_VALUE" }),
      );
      const state = handleLogSnapshot(store, { mode: "state", scope_keys: ["tenant_a"] });
      expect(state.entries.find((e) => e.cell_type === "vault")?.post_state).toEqual({ name: "main", api_key: "[REDACTED]" });
      expect(state.entries.find((e) => e.cell_type === "ghost")?.post_state).toBeNull();
      expect(JSON.stringify(state).includes("RAW_SECRET_VALUE")).toBe(false);
      expect(JSON.stringify(state).includes("ORPHAN_SECRET_VALUE")).toBe(false);
      const history = handleLogSnapshot(store, { mode: "history", scope_keys: ["tenant_a"] });
      expect(JSON.stringify(history).includes("RAW_SECRET_VALUE")).toBe(false);
      const tail = handleLogTail(store, { after_seq: 0, limit: 10, mode: "state", scope_keys: ["tenant_a"] });
      expect(JSON.stringify(tail).includes("RAW_SECRET_VALUE")).toBe(false);
    } finally {
      store.close();
    }
  });

  test("tombstone in snapshot and tail; scope_keys tenant isolation; bundle_changed passthrough", () => {
    const store = openStore(makeDir());
    try {
      commitCell(store, { turn_id: "t1", partition_key: "ord_1" }, JSON.stringify({ n: 1 }));
      commitCell(store, { turn_id: "t2", scope_key: "tenant_b", partition_key: "ord_9" }, JSON.stringify({ n: 9 }));
      commitCell(store, { turn_id: "t3", partition_key: "ord_1", deleted_at: 5_000, state_epoch: 2 }, null);
      inImmediateTxn(store, (db) => {
        const seq = bumpMutationSeq(db, "state");
        insertJournalInTxn(db, {
          ...journalRow({}),
          turn_id: `bundle_changed_${seq}`,
          signal_id: "",
          corr_id: "",
          target: "bundle.swap",
          cell_type: "",
          partition_key: "",
          scope_key: "",
          permit_id: "",
          ctx_ts: 6_000,
          ingest_ts: 6_000,
          state_diff_json: JSON.stringify({
            from_sha: "a".repeat(64),
            to_sha: "b".repeat(64),
            direction: "forward",
            schema_hash: "c".repeat(64),
          }),
          commit_seq: seq,
          state_epoch: 0,
        });
      });

      const snapshot = handleLogSnapshot(store, { mode: "state", scope_keys: ["tenant_a"] });
      expect(snapshot.entries).toHaveLength(1);
      expect(snapshot.entries[0]).toMatchObject({ scope_key: "tenant_a", partition_key: "ord_1", deleted_at: 5_000, post_state: null });

      const tail = handleLogTail(store, { after_seq: 0, limit: 10, mode: "state", scope_keys: ["tenant_a"] });
      expect(tail.entries.map((e) => e.kind)).toEqual(["row", "row", "bundle_changed"]);
      const tombstone = tail.entries[1];
      if (tombstone?.kind !== "row") throw new Error("expected tombstone row");
      expect(tombstone).toMatchObject({ scope_key: "tenant_a", deleted_at: 5_000, post_state: null });
      expect(JSON.stringify(tail).includes("tenant_b")).toBe(false);
      expect(JSON.stringify(tail).includes("ord_9")).toBe(false);
    } finally {
      store.close();
    }
  });

  test("expired cursor: after_seq beyond high water and pruned retention", () => {
    const store = openStore(makeDir());
    try {
      commitCell(store, { turn_id: "t1" }, "{}");
      commitCell(store, { turn_id: "t2" }, "{}");
      commitCell(store, { turn_id: "t3" }, "{}");
      expect(codeOf(() => handleLogTail(store, { after_seq: 99, limit: 10, mode: "state" }))).toBe(DiagCode.E_CURSOR_EXPIRED);
      withStoreDb(store, "immediate", (db) => db.run("DELETE FROM journal WHERE commit_seq < 3"));
      expect(codeOf(() => handleLogTail(store, { after_seq: 1, limit: 10, mode: "state" }))).toBe(DiagCode.E_CURSOR_EXPIRED);
      expect(handleLogTail(store, { after_seq: 2, limit: 10, mode: "state" }).entries).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});

describe("fs-ext log core helpers", () => {
  test("meta tags match only exact tag subsets", () => {
    expect(matchesMetaTagsCore(undefined, undefined)).toBe(true);
    expect(matchesMetaTagsCore({ fs: "rw" }, undefined)).toBe(true);
    expect(matchesMetaTagsCore(undefined, { fs: "rw" })).toBe(false);
    expect(matchesMetaTagsCore({ fs: "rw", tier: 2 }, { fs: "rw" })).toBe(true);
    expect(matchesMetaTagsCore({ fs: "ro" }, { fs: "rw" })).toBe(false);
    expect(matchesMetaTagsCore({ fs: "rw" }, { fs: "rw", tier: 2 })).toBe(false);
  });

  test("corrupt bundle_changed journal row rejects E_SCHEMA_DRIFT", () => {
    const row: JournalRow = {
      seq: 1,
      turn_id: "turn_1",
      signal_id: "sig_1",
      corr_id: "corr_1",
      target: "bundle.swap",
      cell_type: "",
      partition_key: "",
      scope_key: "*",
      permit_id: "perm_1",
      audit_meta_json: null,
      input_json: "{}",
      pre_state_json: null,
      prefetched_json: null,
      ctx_ts: 1_000,
      outcome: "committed",
      duration_ms: 1,
      attempts: 1,
      budget_spent: 0,
      error_code: null,
      state_diff_json: null,
      effects_json: "[]",
      logs_json: "[]",
      ingest_ts: 1_000,
      commit_seq: 1,
      state_epoch: 0,
      schema_ver: 1,
      taint: "clean",
      deleted_at: null,
      post_state_zst: null,
    };
    expect(codeOf(() => bundleChangedEntryCore(row))).toBe(DiagCode.E_SCHEMA_DRIFT);
    expect(codeOf(() => bundleChangedEntryCore({ ...row, state_diff_json: canonicalizeJcs({ to_sha: 7 }) }))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });
});

describe("fs-ext real delete turn tombstone", () => {
  const turnCtx = (liveEpoch: number): ClaimedTurnContext => ({
    cell: {
      cellType: "order",
      cellMode: "partitioned",
      partitionKey: "ord_1",
      taint: "clean",
      lastTs: 0,
      preStateJson: null,
      preStateStatus: null,
      allowedTransitions: [],
    },
    permit: { scopeKey: "tenant_a", rights: ["*"], revoked: false, pausedUntil: null, budget: 100, expiresAt: null },
    root: { revoked: false, budget: 100 },
    budget: { corrTurnCount: 0, turnBudgetCeiling: null, maxAttempts: 3, wireBytesCeiling: 65_536 },
    fence: { spec: null, liveEpoch },
    schemas: { state: null, input: null, outbound: {}, ioRequest: {} },
    routing: {
      requiredRights: [],
      requireClean: false,
      signalTaint: "clean",
      signalScopeKey: "tenant_a",
      prefetchDefs: [],
      topicSubscribers: {},
      partitionedByCell: {},
      cellSchemaVers: {},
      vaultRefs: [],
    },
  });
  const runTurn = (store: EngineStore, signalId: string, mode: "set" | "delete", liveEpoch: number, nowMs: number): void => {
    const signal: SignalRow = {
      id: signalId,
      target: mode === "set" ? "order:ord_1.create" : "order:ord_1.remove",
      partition_key: "ord_1",
      target_cell: "order",
      payload_ref: "{}",
      permit_id: "perm_1",
      root_id: "perm_1",
      scope_key: "tenant_a",
      corr_id: `corr_${signalId}`,
      causation_id: null,
      cancel_key: null,
      deliver_at: nowMs,
      idempotency_key: `idem_${signalId}`,
      priority: "WORK",
      schema_ver: 1,
      precondition_json: null,
      taint: "clean",
      status: "leased",
      leased_until: null,
      attempts: 0,
      audit_meta_json: null,
    };
    inImmediateTxn(store, (db) => {
      insertSignalInTxn(store, db, signal);
      db.run("UPDATE signals SET status = 'leased' WHERE id = ?", [signalId]);
    });
    const plan = planTurnCommitCore({
      signal,
      ctx: turnCtx(liveEpoch),
      output: {
        effects: [mode === "set" ? { kind: "Mutate", mode: "set", next_state: { n: 1 } } : { kind: "Mutate", mode: "delete" }],
        logs: [],
      },
      redactedInputJson: "{}",
      redactedPrefetchedJson: null,
      redactedPreStateJson: mode === "set" ? null : canonicalizeJcs({ n: 1 }),
      redactedLogs: [],
      nowMs,
      durationMs: 1,
      hmac: hmacSha256Hex,
    });
    expect(commitTurnPlan(store, plan)).toEqual({ claimed: 1, committed: 1, failed: 0 });
  };

  test("delete-effect turn journals deleted_at; tail and snapshot tombstones agree; set turn stays null", () => {
    const store = openStore(makeDir());
    try {
      runTurn(store, "sig_set", "set", 0, 1_000);
      runTurn(store, "sig_delete", "delete", 1, 2_000);

      const journal = withReadonlyViewDb(store, (db) => [
        ...db.all<{ outcome: string; deleted_at: number | null }>("SELECT outcome, deleted_at FROM journal ORDER BY seq"),
      ]);
      expect(journal).toEqual([
        { outcome: "committed", deleted_at: null },
        { outcome: "committed", deleted_at: 2_000 },
      ]);

      const tail = handleLogTail(store, { after_seq: 0, limit: 10, mode: "state", scope_keys: ["tenant_a"] });
      expect(tail.entries).toHaveLength(2);
      const setEntry = tail.entries[0];
      const deleteEntry = tail.entries[1];
      if (setEntry?.kind !== "row" || deleteEntry?.kind !== "row") throw new Error("expected row entries");
      expect(setEntry.deleted_at).toBeNull();
      expect(setEntry.state_epoch).toBe(1);
      expect(setEntry.post_state).toEqual({ n: 1 });
      expect(deleteEntry.deleted_at).toBe(2_000);
      expect(deleteEntry.state_epoch).toBe(2);
      expect(deleteEntry.post_state).toBeNull();

      const snapshot = handleLogSnapshot(store, { mode: "state", scope_keys: ["tenant_a"] });
      expect(snapshot.entries).toHaveLength(1);
      const tombstone = snapshot.entries[0];
      if (tombstone?.kind !== "row") throw new Error("expected tombstone row");
      expect(tombstone.deleted_at).toBe(2_000);
      expect(tombstone.post_state).toBeNull();
      expect(tombstone.state_epoch).toBe(2);
    } finally {
      store.close();
    }
  });
});
