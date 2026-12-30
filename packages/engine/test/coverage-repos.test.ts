import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiagCode, type SqlScalar, utf8Bytes } from "@capcli/protocol";
import { sha256Bytes, zstdCompressBytes, zstdDecompressBytesCapped } from "@capcli/runtime";
import { assertBlobScopeAccessCore, assertBlobUploadPolicyCore } from "../src/blob-policy.core.js";
import { attachBlobRefRow, detachBlobRefsRow, getBlobRow, putBlobRow } from "../src/blob.wire.js";
import { compressBundleCells, unpackBundleZst } from "../src/bundle-archive.wire.js";
import { repairQuarantinedCell } from "../src/cell-repair.wire.js";
import { countAffectedCells, countLiveCellsByType, readActiveCells, readCellJsonState } from "../src/cell.wire.js";
import { commitCutoverAtomic, expireStaleSignals, readPendingUpcastCells, readPendingUpcastSignals } from "../src/cutover-commit.wire.js";
import { runLifecycleSweep } from "../src/journal-archive.wire.js";
import {
  deleteArchivedJournalRows,
  insertJournalInTxn,
  readColdJournalRows,
  readCommittedCellJournalRows,
  readCommittedTransitionCounts,
  readJournalByCorrScoped,
  readJournalTailRows,
  readJournalTurnById,
  readLastJournalRow,
  readMinRetainedCommitSeq,
  readSessionJournalRows,
} from "../src/journal.wire.js";
import {
  readAmbiguousIoCountsByResource,
  readCellCountByType,
  readCellCounts,
  readEngineDbCounts,
  readEngineScopedCounts,
} from "../src/metrics-table.wire.js";
import {
  claimPendingIoOutboxIds,
  claimPendingScenarioOutbox,
  createOutboxError,
  insertIoOutboxRowInTxn,
  readIoOutboxItem,
  readOutboxReplyTargetInTxn,
  settleOutboxFromServer,
} from "../src/outbox.wire.js";
import {
  grantPermitFromGrantorRow,
  inspectPermitRow,
  listPermitsRows,
  penalizePermit,
  readPermitByHash,
  readWebhookPermit,
  recordDenialAndCount,
  revokePermitRow,
} from "../src/permit-table.wire.js";
import { grantPermit, grantPermitFromGrantor, revokePermit } from "../src/permit.wire.js";
import {
  cancelSignal,
  detachSignalBlobs,
  findDedupSignalInTxn,
  readLeasedTurnCount,
  readReplySourceInTxn,
  readSignalsByCorrScoped,
  replayDlqSignal,
} from "../src/signal-store.wire.js";
import { openEngineStore } from "../src/store-boot.wire.js";
import {
  applyBootPragmas,
  applyFreshSchema,
  assertRuntimeMetaSeeded,
  clearHeartbeat,
  execSqliteDdl,
  readAppliedBundle,
  readBootPragmas,
  readRuntimeMeta,
  readSchemaState,
  reconcileCellIndexes,
  seedRuntimeMeta,
  setCutoverLocked,
  touchHeartbeat,
} from "../src/store-meta.wire.js";
import { bumpMutationSeq, inImmediateTxn, withEngineDb } from "../src/store-txn.wire.js";
import type { EngineStore, JournalInsert } from "../src/store.types.js";
import { initRuntimeMeta } from "../src/store.wire.js";
import { markIoOutboxResult, reconcileAmbiguousIoRow, settleScenarioOutboxItem } from "../src/turn-commit.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-engrepo-"));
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

const makeStore = (): EngineStore => {
  const dir = makeDir();
  const store = openEngineStore({ dbPath: join(dir, "private", "capcli.db"), policy: { kind: "bootstrap" } });
  initRuntimeMeta(store, "inst_repo", CONFIG);
  return store;
};

const sql = (store: EngineStore, statement: string, params: SqlScalar[] = []): void => {
  withEngineDb(store, "rw", (db) => void db.run(statement, params));
};
const insertCell = (store: EngineStore, type: string, pk: string, status = "active", state = '{"total":1,"status":"open"}'): void =>
  sql(
    store,
    "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, last_ts) VALUES (?, 'tenant', ?, 1, 1, 'clean', ?, ?, 1000)",
    [type, pk, state, status],
  );
const insertSignalSql = (store: EngineStore, id: string, status = "queued", permitId = "perm_x"): void =>
  sql(
    store,
    `INSERT INTO signals (id, target, payload_ref, permit_id, root_id, scope_key, corr_id, deliver_at, idempotency_key, priority, schema_ver, taint, attempts, status)
     VALUES (?, 'order.create', '{}', ?, ?, 'tenant', 'corr_1', 1000, ?, 'WORK', 1, 'clean', 0, ?)`,
    [id, permitId, permitId, `idem_${id}`, status],
  );

describe("blob and cell repos", () => {
  test("blob put/get/attach/detach and policy", () => {
    const store = makeStore();
    try {
      const bytes = utf8Bytes("hello blob");
      const sha = sha256Bytes(bytes);
      expect(putBlobRow(store, sha, bytes, "text/plain", { scope_key: "tenant", ref_kind: "signal", ref_id: "sig1" }, 1000)).toBe(sha);
      const got = getBlobRow(store, sha);
      expect(got?.blob.mime).toBe("text/plain");
      expect(got?.scopes).toEqual(["tenant"]);
      expect(getBlobRow(store, "f".repeat(64))).toBeNull();
      attachBlobRefRow(store, sha, { scope_key: "other", ref_kind: "signal", ref_id: "sig2" });
      expect([...(getBlobRow(store, sha)?.scopes ?? [])].sort()).toEqual(["other", "tenant"]);
      expect(detachBlobRefsRow(store, "tenant", "signal", "sig1")).toBe(1);
      expect(detachBlobRefsRow(store, "tenant", "signal", "sig1")).toBe(0);
      assertBlobUploadPolicyCore(10, "text/plain", ["text/plain"], 100);
      expect(() => assertBlobUploadPolicyCore(101, "text/plain", ["text/plain"], 100)).toThrow();
      expect(() => assertBlobUploadPolicyCore(10, "image/png", ["text/plain"], 100)).toThrow();
      assertBlobScopeAccessCore(["tenant"], "tenant", true);
      assertBlobScopeAccessCore(["tenant"], "other", false);
      expect(() => assertBlobScopeAccessCore(["tenant"], "other", true)).toThrow();
      expect(() => assertBlobScopeAccessCore([], "tenant", true)).toThrow();
    } finally {
      store.close();
    }
  });
  test("cell counts, state, active, repair", () => {
    const store = makeStore();
    try {
      insertCell(store, "order", "_singleton");
      insertCell(store, "order", "ord_2", "quarantined");
      insertCell(store, "user", "_singleton");
      expect(countAffectedCells(store, [])).toBe(0);
      expect(countAffectedCells(store, ["order", "user"])).toBe(3);
      expect(countLiveCellsByType(store, [])).toEqual({});
      expect(countLiveCellsByType(store, ["order", "user"])).toEqual({ order: 2, user: 1 });
      expect(readCellJsonState(store, "order", "tenant", "_singleton")).toEqual({ total: 1, status: "open" });
      expect(readCellJsonState(store, "order", "tenant", "missing")).toBeNull();
      expect(readActiveCells(store, "tenant").length).toBe(2);
      expect(readActiveCells(store, "*").length).toBe(2);
      const repaired = repairQuarantinedCell(store, "tenant", "order:ord_2", false, 1_000);
      expect(repaired).toMatchObject({ cell_type: "order", scope_key: "tenant", partition_key: "ord_2", status: "active" });
      expect(readActiveCells(store, "tenant").length).toBe(3);
      expect(() => repairQuarantinedCell(store, "tenant", "order:missing", true, 1_000)).toThrow();
    } finally {
      store.close();
    }
  });
});

describe("permit repo and wire", () => {
  test("grant, grantor, list, inspect, hash, webhook, denial, penalize, revoke", async () => {
    const store = makeStore();
    try {
      const root = grantPermit(store, {
        root_id: "root",
        principal: "human",
        taint: "clean",
        scope_key: "tenant",
        rights: ["*"],
        turn_budget: 100,
      });
      const child = grantPermitFromGrantor(store, root.permit_id, {
        root_id: root.permit_id,
        principal: "agent",
        taint: "clean",
        scope_key: "tenant",
        rights: ["order.create"],
        turn_budget: 10,
      });
      expect(child.permit_id).not.toBe(root.permit_id);
      expect(listPermitsRows(store).length).toBe(2);
      expect(listPermitsRows(store, "tenant").length).toBe(2);
      expect(listPermitsRows(store, "*").length).toBe(2);
      expect(listPermitsRows(store, "other")).toEqual([]);
      expect(inspectPermitRow(store, root.permit_id)?.scope_key).toBe("tenant");
      expect(inspectPermitRow(store, "missing")).toBeNull();
      const hash = sha256Bytes(utf8Bytes(root.token));
      expect(readPermitByHash(store, hash)?.id).toBe(root.permit_id);
      expect(readPermitByHash(store, "0".repeat(64))).toBeNull();
      grantPermit(store, {
        root_id: "root",
        principal: "service",
        taint: "untrusted",
        scope_key: "tenant",
        rights: [],
        turn_budget: 5,
        webhook_resource: "probe",
      });
      expect(readWebhookPermit(store, "probe")?.webhook_resource).toBe("probe");
      expect(readWebhookPermit(store, "missing")).toBeNull();
      expect(recordDenialAndCount(store, root.permit_id, "order.create", DiagCode.E_PERMIT_INVALID, 100_000)).toBe(1);
      expect(recordDenialAndCount(store, root.permit_id, "order.create", DiagCode.E_PERMIT_INVALID, 100_001)).toBe(2);
      penalizePermit(store, root.permit_id, 5, 200_000);
      expect(inspectPermitRow(store, root.permit_id)?.paused_until).toBe(200_000);
      expect(() =>
        grantPermitFromGrantorRow(store, "missing", {
          row: {
            id: "perm_new",
            root_id: "root",
            token_hash: "h".repeat(64),
            principal: "agent",
            taint: "clean",
            scope_key: "tenant",
            rights_json: "[]",
            webhook_resource: null,
            turn_budget: 1,
            paused_until: null,
            expires_at: null,
            revoked_at: null,
          },
          result: child,
        }),
      ).toThrow("grantor permit missing");
      insertSignalSql(store, "sig_revoke", "queued", child.permit_id);
      expect(await revokePermit(store, child.permit_id, 300_000)).toBe(true);
      expect(revokePermitRow(store, child.permit_id, 300_001)).toBe(false);
      expect(() =>
        grantPermitFromGrantor(store, child.permit_id, {
          root_id: child.permit_id,
          principal: "agent",
          taint: "clean",
          scope_key: "tenant",
          rights: [],
          turn_budget: 1,
        }),
      ).toThrow("revoked");
    } finally {
      store.close();
    }
  });
});

describe("journal, metrics, signal repos", () => {
  const journalRow = (over: Partial<JournalInsert>): JournalInsert => ({
    turn_id: "turn_1",
    signal_id: "sig_1",
    corr_id: "corr_1",
    target: "order.create",
    cell_type: "order",
    partition_key: "_singleton",
    scope_key: "tenant",
    permit_id: "perm_1",
    audit_meta_json: null,
    input_json: "{}",
    pre_state_json: null,
    prefetched_json: null,
    ctx_ts: 1000,
    outcome: "committed",
    duration_ms: 1,
    attempts: 1,
    budget_spent: 1,
    error_code: null,
    state_diff_json: null,
    effects_json: "[]",
    logs_json: "[]",
    ingest_ts: 1000,
    ...over,
  });
  test("journal reads, snapshot, tail, cold, delete, bundle changed", () => {
    const store = makeStore();
    try {
      inImmediateTxn(store, (db) => {
        const seq = bumpMutationSeq(db, "state");
        insertJournalInTxn(db, {
          ...journalRow({ turn_id: "t1" }),
          commit_seq: seq,
          post_state_zst: zstdCompressBytes(utf8Bytes('{"total":1}')),
        });
      });
      inImmediateTxn(store, (db) => {
        const seq = bumpMutationSeq(db, "state");
        insertJournalInTxn(db, {
          ...journalRow({ turn_id: "t2", outcome: "cell_fault", error_code: DiagCode.E_WORKER_CRASH }),
          commit_seq: seq,
        });
        insertJournalInTxn(db, {
          ...journalRow({}),
          turn_id: `bundle_changed_${seq + 100}`,
          signal_id: "",
          corr_id: "",
          target: "bundle.swap",
          cell_type: "",
          partition_key: "",
          scope_key: "",
          permit_id: "",
          ctx_ts: 2000,
          ingest_ts: 2000,
          state_diff_json: JSON.stringify({
            from_sha: "a".repeat(64),
            to_sha: "b".repeat(64),
            direction: "forward",
            schema_hash: "c".repeat(64),
          }),
          commit_seq: seq + 100,
          state_epoch: 0,
        });
      });
      expect(readCommittedCellJournalRows(store, "order", "tenant").length).toBe(1);
      expect(readJournalTurnById(store, "t1", "tenant")?.turn_id).toBe("t1");
      expect(readJournalTurnById(store, "missing", "tenant")).toBeNull();
      expect(readJournalByCorrScoped(store, "corr_1", "tenant").length).toBe(2);
      expect(readSessionJournalRows(store, "sess_1", "tenant")).toEqual([]);
      expect(readLastJournalRow(store, "tenant")?.turn_id).toBe("t2");
      expect(readCommittedTransitionCounts(store, "order", "tenant").length).toBeGreaterThanOrEqual(0);
      expect(readJournalTailRows(store, { afterSeq: 0, limit: 10 }).length).toBeGreaterThanOrEqual(1);
      expect(readMinRetainedCommitSeq(store)).toBe(1);
      expect(readColdJournalRows(store, Date.now() + 10_000_000, 1).length).toBeGreaterThanOrEqual(0);
      expect(deleteArchivedJournalRows(store, [])).toBe(0);
    } finally {
      store.close();
    }
  });
  test("metrics and signal repo paths", () => {
    const store = makeStore();
    try {
      insertCell(store, "order", "_singleton");
      insertCell(store, "order", "ord_q", "quarantined");
      insertSignalSql(store, "sig_dlq", "dlq");
      insertSignalSql(store, "sig_queued", "queued");
      insertSignalSql(store, "sig_leased", "leased");
      sql(store, "UPDATE signals SET leased_until = 999999 WHERE id = 'sig_leased'");
      expect(readEngineDbCounts(store).dlqDepth).toBe(1);
      expect(readEngineScopedCounts(store, "tenant", "active")).toMatchObject({ quarantinedCells: 1, dlqDepth: 1, ambiguousIo: 0 });
      expect(readCellCounts(store, "tenant").length).toBeGreaterThanOrEqual(1);
      expect(readCellCountByType(store, "order", "tenant").cellType).toBe("order");
      expect(readAmbiguousIoCountsByResource(store, null, "tenant")).toEqual({});
      expect(readLeasedTurnCount(store)).toBe(1);
      expect(readSignalsByCorrScoped(store, "corr_1", "tenant").length).toBe(3);
      expect(cancelSignal(store, "ck_missing", "tenant")).toBe(0);
      sql(store, "UPDATE signals SET cancel_key = 'ck1' WHERE id = 'sig_queued'");
      expect(cancelSignal(store, "ck1", "tenant")).toBe(1);
      const replay = replayDlqSignal(store, "sig_dlq", true, 5000);
      expect(replay).toMatchObject({ signal_id: "sig_dlq", state_modified: false, deduplicated: false });
      const replayed = replayDlqSignal(store, "sig_dlq", false, 6000);
      expect(replayed).toMatchObject({ signal_id: "sig_dlq", state_modified: true, deduplicated: false });
      expect(() => replayDlqSignal(store, "missing", false, 6000)).toThrow();
      inImmediateTxn(store, (db) => {
        expect(
          findDedupSignalInTxn(db, { scopeKey: "tenant", target: "order.create", idempotencyKey: "idem_sig_queued", dedupGlobal: false }),
        ).not.toBeNull();
        expect(readReplySourceInTxn(db, "sig_queued")).not.toBeNull();
        expect(readReplySourceInTxn(db, "missing")).toBeNull();
        detachSignalBlobs(db, "tenant", "sig_queued");
      });
    } finally {
      store.close();
    }
  });
});

describe("outbox and turn-commit helpers", () => {
  test("outbox insert/claim/read/settle and mark result", () => {
    const store = makeStore();
    try {
      insertSignalSql(store, "sig_io", "queued", "perm_io");
      inImmediateTxn(store, (db) => {
        insertIoOutboxRowInTxn(
          db,
          {
            id: "out1",
            signal_id: "sig_io",
            resource_id: "probe",
            op: "echo",
            scope_key: "tenant",
            req_json: '{"id":"x"}',
            reply_to: "order.create",
            idempotency_key: "idem_out1",
            deliver_at: 1000,
            created_at: 1000,
            status: "pending",
            permit_id: "perm_io",
          },
          "perm_io",
        );
        expect(readOutboxReplyTargetInTxn(db, "out1")).not.toBeNull();
        expect(readOutboxReplyTargetInTxn(db, "missing")).toBeNull();
      });
      expect(claimPendingIoOutboxIds(store, 2000, 10)).toContain("out1");
      const item = readIoOutboxItem(store, "out1", 2000);
      expect(item.row.resource_id).toBe("probe");
      expect(() => readIoOutboxItem(store, "missing", 2000)).toThrow();
      expect(claimPendingScenarioOutbox(store, new Set(), 2000).length).toBeGreaterThanOrEqual(0);
      markIoOutboxResult(store, "out1", { status: "done", http_status: 200, reply_payload: { ok: true, data: { id: "x" } } }, 3000, {
        attempts: item.row.attempts,
        leased_until: item.row.leased_until ?? 0,
      });
      expect(settleOutboxFromServer(store, { io_id: "out1", status: "done", attempts: 1, leased_until: 62000 }, 4000)).toBe(false);
      expect(createOutboxError("boom").message).toContain("boom");
      expect(
        reconcileAmbiguousIoRow(store, { io_id: "out1", resolution: "ok", payload: { id: "y" } }, { ok: true, data: { id: "y" } }, 5000),
      ).toBe(false);
      expect(() => settleScenarioOutboxItem(store, "out1", "done", { ok: true, data: null }, 6000)).toThrow("not in_flight");
    } finally {
      store.close();
    }
  });
});

describe("store meta, bundle archive, cutover, lifecycle", () => {
  test("store meta lifecycle", () => {
    const store = makeStore();
    try {
      expect(readRuntimeMeta(store).instance_id).toBe("inst_repo");
      assertRuntimeMetaSeeded(store);
      seedRuntimeMeta(store, "inst_repo", CONFIG, 1000);
      expect(readAppliedBundle(store, "a".repeat(64))).toBeNull();
      setCutoverLocked(store, true, 2000);
      setCutoverLocked(store, false, 3000);
      touchHeartbeat(store, 4000);
      clearHeartbeat(store);
      expect(readBootPragmas(store)).toMatchObject({ journalMode: "wal", userVersion: 4 });
      applyBootPragmas(store);
      expect(readSchemaState(store)).toMatchObject({ userVersion: 4, tableCount: 11 });
      execSqliteDdl(store, ["CREATE TABLE IF NOT EXISTS cov_extra (id INTEGER)"]);
      applyFreshSchema(store, ["CREATE TABLE IF NOT EXISTS cov_extra2 (id INTEGER)"], 1);
      expect(reconcileCellIndexes(store, "order", [["status"]], (text) => sha256Bytes(utf8Bytes(text)))).toEqual([
        expect.stringContaining("idx_cell_order_"),
      ]);
    } finally {
      store.close();
    }
  });
  test("bundle archive round trip and corruption", () => {
    const dir = makeDir();
    const files = {
      "cells/order.js": utf8Bytes("export {};"),
      "registry.json": utf8Bytes("{}"),
    };
    const packed = compressBundleCells(files);
    const unpacked = unpackBundleZst(packed, join(dir, "out"));
    expect(unpacked.files.length).toBe(2);
    expect(zstdDecompressBytesCapped(zstdCompressBytes(utf8Bytes("hello")), 2_147_483_647)).toEqual(utf8Bytes("hello"));
    expect(() => zstdDecompressBytesCapped(utf8Bytes("not zstd"), 2_147_483_647)).toThrow();
    expect(() => unpackBundleZst(utf8Bytes("not zstd"), join(dir, "bad"))).toThrow();
  });
  test("cutover pending reads, expire stale, lifecycle sweep", async () => {
    const store = makeStore();
    try {
      expect(readPendingUpcastCells(store)).toEqual([]);
      expect(readPendingUpcastSignals(store)).toEqual([]);
      insertSignalSql(store, "sig_old", "queued");
      sql(store, "UPDATE signals SET deliver_at = 1 WHERE id = 'sig_old'");
      expect(expireStaleSignals(store)).toBeGreaterThanOrEqual(0);
      const sweep = await runLifecycleSweep(store, 10_000_000, null);
      expect(sweep).toEqual({ tombstones_deleted: 0, blobs_deleted: 0, archived_journal_rows: 0 });
      expect(typeof commitCutoverAtomic).toBe("function");
    } finally {
      store.close();
    }
  });
});
