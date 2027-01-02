import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EngineStore, initRuntimeMeta, openEngineStore } from "@capcli/engine";
import type { QueuedApplyRow } from "@capcli/protocol";
import { type SqliteSession, openSqliteDatabase } from "@capcli/runtime";
import {
  countPendingAppliesForRoot,
  getPendingApply,
  insertPendingApply,
  listPendingApplies,
  transitionPendingApply,
} from "../src/apply.wire.js";

const inImmediateTxn = <T>(store: { readonly dbPath: string }, fn: (db: SqliteSession) => T): T => {
  const db = openSqliteDatabase(store.dbPath, { pragmas: { busyTimeoutMs: 500 } });
  try {
    return db.session.transaction(() => fn(db.session));
  } finally {
    db.close();
  }
};

const SEED_WRITE_SEQ = 7;
const SEED_ACTIVE_SHA = "a".repeat(64);
const row = (id: string, createdAt: number): QueuedApplyRow => ({
  id,
  root_id: "root",
  bundle_sha256: "b".repeat(64),
  base_bundle_sha: SEED_ACTIVE_SHA,
  env: "dev",
  change_class: "additive_surface",
  proposed_by: "human",
  created_at: createdAt,
  status: "pending",
});

const withDb = (fn: (store: EngineStore) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-pending-apply-"));
  mkdirSync(join(dir, "private"), { recursive: true });
  const store = openEngineStore(join(dir, "private", "state.db"), { kind: "bootstrap" });
  try {
    initRuntimeMeta(
      store,
      "inst_test",
      JSON.stringify({
        env: "dev",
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
    inImmediateTxn(store, (db) =>
      db.run("UPDATE runtime_meta SET write_seq = ?, active_bundle_sha = ? WHERE id = 1", [SEED_WRITE_SEQ, SEED_ACTIVE_SHA]),
    );
    fn(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
};

const meta = (store: EngineStore): { readonly write_seq: number; readonly active_bundle_sha: string } =>
  inImmediateTxn(store, (db) => {
    const found = db.get<{ readonly write_seq: number; readonly active_bundle_sha: string }>(
      "SELECT write_seq, active_bundle_sha FROM runtime_meta WHERE id = 1",
    );
    if (found === null) throw new Error("runtime_meta seed missing");
    return found;
  });

describe("pending-apply repo", () => {
  test("insert/approve/reject/expire never increment runtime_meta.write_seq or move active_bundle_sha", () => {
    withDb((store) => {
      const inserted = insertPendingApply(store, row("pa_approve", 1_000), 1_000);
      expect(inserted.status).toBe("pending");
      expect(inserted.created_at).toBe(1_000);
      expect(meta(store)).toEqual({ write_seq: SEED_WRITE_SEQ, active_bundle_sha: SEED_ACTIVE_SHA });

      const approved = transitionPendingApply(store, "pa_approve", "approved", 1_100);
      expect(approved.status).toBe("approved");
      expect(meta(store)).toEqual({ write_seq: SEED_WRITE_SEQ, active_bundle_sha: SEED_ACTIVE_SHA });

      insertPendingApply(store, row("pa_reject", 1_200), 1_200);
      expect(meta(store).write_seq).toBe(SEED_WRITE_SEQ);
      expect(transitionPendingApply(store, "pa_reject", "rejected", 1_300).status).toBe("rejected");
      expect(meta(store)).toEqual({ write_seq: SEED_WRITE_SEQ, active_bundle_sha: SEED_ACTIVE_SHA });

      insertPendingApply(store, row("pa_expire", 1_400), 1_400);
      expect(transitionPendingApply(store, "pa_expire", "expired", 1_500).status).toBe("expired");
      expect(meta(store)).toEqual({ write_seq: SEED_WRITE_SEQ, active_bundle_sha: SEED_ACTIVE_SHA });
    });
  });

  test("closed transitions reject terminal re-transition, pending target, and unknown id", () => {
    withDb((store) => {
      insertPendingApply(store, row("pa_a", 1_000), 1_000);
      transitionPendingApply(store, "pa_a", "approved", 1_100);
      expect(() => transitionPendingApply(store, "pa_a", "rejected", 1_200)).toThrow(
        "invalid pending apply transition approved -> rejected",
      );
      expect(() => transitionPendingApply(store, "pa_a", "expired", 1_200)).toThrow("invalid pending apply transition approved -> expired");

      insertPendingApply(store, row("pa_b", 1_300), 1_300);
      transitionPendingApply(store, "pa_b", "rejected", 1_400);
      expect(() => transitionPendingApply(store, "pa_b", "approved", 1_500)).toThrow(
        "invalid pending apply transition rejected -> approved",
      );

      insertPendingApply(store, row("pa_c", 1_600), 1_600);
      transitionPendingApply(store, "pa_c", "expired", 1_700);
      expect(() => transitionPendingApply(store, "pa_c", "approved", 1_800)).toThrow(
        "invalid pending apply transition expired -> approved",
      );

      insertPendingApply(store, row("pa_d", 1_900), 1_900);
      expect(() => transitionPendingApply(store, "pa_d", "pending", 2_000)).toThrow("invalid pending apply transition to pending");
      expect(getPendingApply(store, "pa_d")?.status).toBe("pending");

      expect(() => transitionPendingApply(store, "pa_missing", "approved", 2_100)).toThrow("pending apply not found pa_missing");
      expect(meta(store).write_seq).toBe(SEED_WRITE_SEQ);
    });
  });

  test("insert requires pending status; duplicate insert keeps the stored row", () => {
    withDb((store) => {
      expect(() => insertPendingApply(store, { ...row("pa_x", 1_000), status: "approved" }, 1_000)).toThrow(
        "pending apply insert requires status pending (got approved)",
      );
      insertPendingApply(store, row("pa_x", 1_000), 1_000);
      const again = insertPendingApply(store, { ...row("pa_x", 9_999), proposed_by: "other" }, 9_999);
      expect(again.created_at).toBe(1_000);
      expect(again.proposed_by).toBe("human");
      expect(meta(store).write_seq).toBe(SEED_WRITE_SEQ);
    });
  });

  test("list order, status filter, and per-root pending count", () => {
    withDb((store) => {
      insertPendingApply(store, row("pa_1", 1_000), 1_000);
      insertPendingApply(store, row("pa_2", 2_000), 2_000);
      insertPendingApply(store, { ...row("pa_3", 3_000), root_id: "other" }, 3_000);
      transitionPendingApply(store, "pa_2", "approved", 2_100);
      expect(listPendingApplies(store).map((r) => r.id)).toEqual(["pa_3", "pa_2", "pa_1"]);
      expect(listPendingApplies(store, "pending").map((r) => r.id)).toEqual(["pa_3", "pa_1"]);
      expect(countPendingAppliesForRoot(store, "root")).toBe(1);
      expect(countPendingAppliesForRoot(store, "other")).toBe(1);
      expect(getPendingApply(store, "pa_nope")).toBeNull();
    });
  });
});
