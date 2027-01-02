import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EngineStore, initRuntimeMeta, openEngineStore, pendingApplies } from "@capcli/engine";
import type { QueuedApplyRow } from "@capcli/protocol";
import { type SqliteSession, openSqliteDatabase } from "@capcli/runtime";

const inImmediateTxn = <T>(store: { readonly db_path: string }, fn: (db: SqliteSession) => T): T => {
  const db = openSqliteDatabase(store.db_path, { pragmas: { busyTimeoutMs: 500 } });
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
      const inserted = pendingApplies(store).insert(row("pa_approve", 1_000), 1_000);
      expect(inserted.status).toBe("pending");
      expect(inserted.created_at).toBe(1_000);
      expect(meta(store)).toEqual({ write_seq: SEED_WRITE_SEQ, active_bundle_sha: SEED_ACTIVE_SHA });

      const approved = pendingApplies(store).transition("pa_approve", "approved", 1_100);
      expect(approved.status).toBe("approved");
      expect(meta(store)).toEqual({ write_seq: SEED_WRITE_SEQ, active_bundle_sha: SEED_ACTIVE_SHA });

      pendingApplies(store).insert(row("pa_reject", 1_200), 1_200);
      expect(meta(store).write_seq).toBe(SEED_WRITE_SEQ);
      expect(pendingApplies(store).transition("pa_reject", "rejected", 1_300).status).toBe("rejected");
      expect(meta(store)).toEqual({ write_seq: SEED_WRITE_SEQ, active_bundle_sha: SEED_ACTIVE_SHA });

      pendingApplies(store).insert(row("pa_expire", 1_400), 1_400);
      expect(pendingApplies(store).transition("pa_expire", "expired", 1_500).status).toBe("expired");
      expect(meta(store)).toEqual({ write_seq: SEED_WRITE_SEQ, active_bundle_sha: SEED_ACTIVE_SHA });
    });
  });

  test("closed transitions reject terminal re-transition, pending target, and unknown id", () => {
    withDb((store) => {
      pendingApplies(store).insert(row("pa_a", 1_000), 1_000);
      pendingApplies(store).transition("pa_a", "approved", 1_100);
      expect(() => pendingApplies(store).transition("pa_a", "rejected", 1_200)).toThrow(
        "invalid pending apply transition approved -> rejected",
      );
      expect(() => pendingApplies(store).transition("pa_a", "expired", 1_200)).toThrow(
        "invalid pending apply transition approved -> expired",
      );

      pendingApplies(store).insert(row("pa_b", 1_300), 1_300);
      pendingApplies(store).transition("pa_b", "rejected", 1_400);
      expect(() => pendingApplies(store).transition("pa_b", "approved", 1_500)).toThrow(
        "invalid pending apply transition rejected -> approved",
      );

      pendingApplies(store).insert(row("pa_c", 1_600), 1_600);
      pendingApplies(store).transition("pa_c", "expired", 1_700);
      expect(() => pendingApplies(store).transition("pa_c", "approved", 1_800)).toThrow(
        "invalid pending apply transition expired -> approved",
      );

      pendingApplies(store).insert(row("pa_d", 1_900), 1_900);
      expect(() => pendingApplies(store).transition("pa_d", "pending", 2_000)).toThrow("invalid pending apply transition to pending");
      expect(pendingApplies(store).get("pa_d")?.status).toBe("pending");

      expect(() => pendingApplies(store).transition("pa_missing", "approved", 2_100)).toThrow("pending apply not found pa_missing");
      expect(meta(store).write_seq).toBe(SEED_WRITE_SEQ);
    });
  });

  test("insert requires pending status; duplicate insert keeps the stored row", () => {
    withDb((store) => {
      expect(() => pendingApplies(store).insert({ ...row("pa_x", 1_000), status: "approved" }, 1_000)).toThrow(
        "pending apply insert requires status pending (got approved)",
      );
      pendingApplies(store).insert(row("pa_x", 1_000), 1_000);
      const again = pendingApplies(store).insert({ ...row("pa_x", 9_999), proposed_by: "other" }, 9_999);
      expect(again.created_at).toBe(1_000);
      expect(again.proposed_by).toBe("human");
      expect(meta(store).write_seq).toBe(SEED_WRITE_SEQ);
    });
  });

  test("list order, status filter, and per-root pending count", () => {
    withDb((store) => {
      pendingApplies(store).insert(row("pa_1", 1_000), 1_000);
      pendingApplies(store).insert(row("pa_2", 2_000), 2_000);
      pendingApplies(store).insert({ ...row("pa_3", 3_000), root_id: "other" }, 3_000);
      pendingApplies(store).transition("pa_2", "approved", 2_100);
      expect(
        pendingApplies(store)
          .list()
          .map((r) => r.id),
      ).toEqual(["pa_3", "pa_2", "pa_1"]);
      expect(
        pendingApplies(store)
          .list("pending")
          .map((r) => r.id),
      ).toEqual(["pa_3", "pa_1"]);
      expect(pendingApplies(store).count_for_root("root")).toBe(1);
      expect(pendingApplies(store).count_for_root("other")).toBe(1);
      expect(pendingApplies(store).get("pa_nope")).toBeNull();
    });
  });
});
