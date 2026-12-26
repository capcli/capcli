import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QueuedApplyRow } from "@capcli/protocol";
import { type SqliteSession, openSqliteDatabase } from "@capcli/runtime";
import {
  countPendingAppliesForRoot,
  getPendingApply,
  insertPendingApply,
  listPendingApplies,
  transitionPendingApply,
} from "../src/pending-apply.repo.js";

// Exact engine DDL for the two tables under proof.
const RUNTIME_META_DDL =
  "CREATE TABLE IF NOT EXISTS runtime_meta (id INTEGER PRIMARY KEY CHECK (id = 1), instance_id TEXT NOT NULL, write_seq INTEGER NOT NULL DEFAULT 0, active_bundle_sha TEXT, instance_config_json TEXT NOT NULL, mirror_epoch INTEGER NOT NULL DEFAULT 0, mirror_gen INTEGER NOT NULL DEFAULT 0, heartbeat_ts INTEGER NOT NULL DEFAULT 0, cutover_locked INTEGER NOT NULL DEFAULT 0)";
const PENDING_APPLIES_DDL =
  "CREATE TABLE IF NOT EXISTS pending_applies (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, bundle_sha256 TEXT NOT NULL, base_bundle_sha TEXT, env TEXT NOT NULL, change_class TEXT NOT NULL, proposed_by TEXT NOT NULL, created_at INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','expired')))";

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

const withDb = (fn: (db: SqliteSession) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-pending-apply-"));
  const handle = openSqliteDatabase(join(dir, "state.db"), { create: true });
  try {
    const db = handle.session;
    db.exec(RUNTIME_META_DDL);
    db.exec(PENDING_APPLIES_DDL);
    db.run("INSERT INTO runtime_meta (id, instance_id, write_seq, active_bundle_sha, instance_config_json) VALUES (1, ?, ?, ?, ?)", [
      "inst_test",
      SEED_WRITE_SEQ,
      SEED_ACTIVE_SHA,
      "{}",
    ]);
    fn(db);
  } finally {
    handle.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
};

const meta = (db: SqliteSession): { readonly write_seq: number; readonly active_bundle_sha: string } => {
  const found = db.get<{ readonly write_seq: number; readonly active_bundle_sha: string }>(
    "SELECT write_seq, active_bundle_sha FROM runtime_meta WHERE id = 1",
  );
  if (found === null) throw new Error("runtime_meta seed missing");
  return found;
};

describe("pending-apply repo", () => {
  test("insert/approve/reject/expire never increment runtime_meta.write_seq or move active_bundle_sha", () => {
    withDb((db) => {
      const inserted = insertPendingApply(db, row("pa_approve", 1_000), 1_000);
      expect(inserted.status).toBe("pending");
      expect(inserted.created_at).toBe(1_000);
      expect(meta(db)).toEqual({ write_seq: SEED_WRITE_SEQ, active_bundle_sha: SEED_ACTIVE_SHA });

      const approved = transitionPendingApply(db, "pa_approve", "approved", 1_100);
      expect(approved.status).toBe("approved");
      expect(meta(db)).toEqual({ write_seq: SEED_WRITE_SEQ, active_bundle_sha: SEED_ACTIVE_SHA });

      insertPendingApply(db, row("pa_reject", 1_200), 1_200);
      expect(meta(db).write_seq).toBe(SEED_WRITE_SEQ);
      expect(transitionPendingApply(db, "pa_reject", "rejected", 1_300).status).toBe("rejected");
      expect(meta(db)).toEqual({ write_seq: SEED_WRITE_SEQ, active_bundle_sha: SEED_ACTIVE_SHA });

      insertPendingApply(db, row("pa_expire", 1_400), 1_400);
      expect(transitionPendingApply(db, "pa_expire", "expired", 1_500).status).toBe("expired");
      expect(meta(db)).toEqual({ write_seq: SEED_WRITE_SEQ, active_bundle_sha: SEED_ACTIVE_SHA });
    });
  });

  test("closed transitions reject terminal re-transition, pending target, and unknown id", () => {
    withDb((db) => {
      insertPendingApply(db, row("pa_a", 1_000), 1_000);
      transitionPendingApply(db, "pa_a", "approved", 1_100);
      expect(() => transitionPendingApply(db, "pa_a", "rejected", 1_200)).toThrow("invalid pending apply transition approved -> rejected");
      expect(() => transitionPendingApply(db, "pa_a", "expired", 1_200)).toThrow("invalid pending apply transition approved -> expired");

      insertPendingApply(db, row("pa_b", 1_300), 1_300);
      transitionPendingApply(db, "pa_b", "rejected", 1_400);
      expect(() => transitionPendingApply(db, "pa_b", "approved", 1_500)).toThrow("invalid pending apply transition rejected -> approved");

      insertPendingApply(db, row("pa_c", 1_600), 1_600);
      transitionPendingApply(db, "pa_c", "expired", 1_700);
      expect(() => transitionPendingApply(db, "pa_c", "approved", 1_800)).toThrow("invalid pending apply transition expired -> approved");

      insertPendingApply(db, row("pa_d", 1_900), 1_900);
      expect(() => transitionPendingApply(db, "pa_d", "pending", 2_000)).toThrow("invalid pending apply transition to pending");
      expect(getPendingApply(db, "pa_d")?.status).toBe("pending");

      expect(() => transitionPendingApply(db, "pa_missing", "approved", 2_100)).toThrow("pending apply not found pa_missing");
      expect(meta(db).write_seq).toBe(SEED_WRITE_SEQ);
    });
  });

  test("insert requires pending status; duplicate insert keeps the stored row", () => {
    withDb((db) => {
      expect(() => insertPendingApply(db, { ...row("pa_x", 1_000), status: "approved" }, 1_000)).toThrow(
        "pending apply insert requires status pending (got approved)",
      );
      insertPendingApply(db, row("pa_x", 1_000), 1_000);
      const again = insertPendingApply(db, { ...row("pa_x", 9_999), proposed_by: "other" }, 9_999);
      expect(again.created_at).toBe(1_000);
      expect(again.proposed_by).toBe("human");
      expect(meta(db).write_seq).toBe(SEED_WRITE_SEQ);
    });
  });

  test("list order, status filter, and per-root pending count", () => {
    withDb((db) => {
      insertPendingApply(db, row("pa_1", 1_000), 1_000);
      insertPendingApply(db, row("pa_2", 2_000), 2_000);
      insertPendingApply(db, { ...row("pa_3", 3_000), root_id: "other" }, 3_000);
      transitionPendingApply(db, "pa_2", "approved", 2_100);
      expect(listPendingApplies(db).map((r) => r.id)).toEqual(["pa_3", "pa_2", "pa_1"]);
      expect(listPendingApplies(db, "pending").map((r) => r.id)).toEqual(["pa_3", "pa_1"]);
      expect(countPendingAppliesForRoot(db, "root")).toBe(1);
      expect(countPendingAppliesForRoot(db, "other")).toBe(1);
      expect(getPendingApply(db, "pa_nope")).toBeNull();
    });
  });
});
