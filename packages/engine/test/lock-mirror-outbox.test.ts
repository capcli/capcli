import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, DiagCode, canonicalizeJcs } from "@capcli/protocol";
import { restoreSnapshotFile } from "../src/backup-snapshot.wire.js";
import { putBlob } from "../src/blob-store.wire.js";
import { repairQuarantinedCell } from "../src/cell-repair.wire.js";
import type { MirrorBinding } from "../src/driver.types.js";
import { handleLogTail } from "../src/log.wire.js";
import { encodeMirrorHeadCore } from "../src/mirror.core.js";
import { verifyMirrorHeadFreshness } from "../src/mirror.wire.js";
import { authorizeOutbox, settleOutboxFromServer } from "../src/outbox.wire.js";
import { grantPermit } from "../src/permit.wire.js";
import { cancelSignal } from "../src/signal-store.wire.js";
import { acquireLiveDbPathLock, isLiveDbPath } from "../src/sqlite-file.wire.js";
import { openEngineStore } from "../src/store-boot.wire.js";
import { inImmediateTxn, withEngineDb } from "../src/store-txn.wire.js";
import { cachedRegistry, initRuntimeMeta } from "../src/store.wire.js";

const roots: string[] = [];
const makeDir = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `capcli-lmo-${label}-`));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? err.diagnostic.code : "RAW";
  }
};
const configJson = (over: Record<string, unknown> = {}): string =>
  canonicalizeJcs({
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
    ...over,
  });
const openLive = (dir: string, over: Record<string, unknown> = {}) => {
  mkdirSync(join(dir, "private"), { recursive: true });
  const store = openEngineStore({ dbPath: join(dir, "private", "capcli.db"), policy: { kind: "bootstrap" } });
  initRuntimeMeta(store, "inst_lmo", configJson(over));
  return store;
};
const writeSeq = (store: ReturnType<typeof openLive>): number =>
  withEngineDb(store, "ro", (db) => db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? -1);

describe("lock alias identity", () => {
  test("symlink, hardlink CAPCLI.DB, symlinked dir and relative aliases all fail held", () => {
    const dir = makeDir("alias");
    const store = openLive(dir);
    const dbPath = join(dir, "private", "capcli.db");
    try {
      symlinkSync(dbPath, join(dir, "private", "other.db"));
      linkSync(dbPath, join(dir, "private", "CAPCLI.DB"));
      symlinkSync(join(dir, "private"), join(dir, "linkdir"));
      expect(isLiveDbPath(join(dir, "private", "CAPCLI.DB"))).toBe(true);
      expect(isLiveDbPath(join(dir, "private", "other.db"))).toBe(true);
      for (const alias of [join(dir, "private", "other.db"), join(dir, "private", "CAPCLI.DB"), join(dir, "linkdir", "capcli.db")]) {
        expect(codeOf(() => openEngineStore({ dbPath: alias, policy: { kind: "bootstrap" } }))).toBe(DiagCode.E_TXN_TIMEOUT);
      }
      const cwd = process.cwd();
      try {
        process.chdir(join(dir, "private"));
        expect(codeOf(() => openEngineStore({ dbPath: "capcli.db", policy: { kind: "bootstrap" } }))).toBe(DiagCode.E_TXN_TIMEOUT);
        expect(codeOf(() => openEngineStore({ dbPath: "./CAPCLI.DB", policy: { kind: "bootstrap" } }))).toBe(DiagCode.E_TXN_TIMEOUT);
      } finally {
        process.chdir(cwd);
      }
    } finally {
      store.close();
    }
    const reopened = openEngineStore({ dbPath, policy: { kind: "bootstrap" } });
    reopened.close();
  });

  test("orphan WAL is not quarantined while the live lock is held", () => {
    const dir = makeDir("wal");
    mkdirSync(join(dir, "private"), { recursive: true });
    const dbPath = join(dir, "private", "capcli.db");
    writeFileSync(`${dbPath}-wal`, "orphan");
    const held = acquireLiveDbPathLock(dbPath);
    expect(held).not.toBeNull();
    try {
      expect(codeOf(() => openEngineStore({ dbPath, policy: { kind: "bootstrap" } }))).toBe(DiagCode.E_TXN_TIMEOUT);
      expect(existsSync(`${dbPath}-wal`)).toBe(true);
      expect(readFileSync(`${dbPath}-wal`, "utf8")).toBe("orphan");
    } finally {
      held?.release();
    }
    expect(codeOf(() => openEngineStore({ dbPath, policy: { kind: "bootstrap" } }))).not.toBe(DiagCode.E_TXN_TIMEOUT);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
  });

  test("restore over an open store fails held and leaves the db untouched", () => {
    const dir = makeDir("restore");
    const store = openLive(dir);
    const dbPath = join(dir, "private", "capcli.db");
    try {
      const snapDir = makeDir("snap");
      const snap = openLive(snapDir);
      snap.close();
      const before = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
      expect(codeOf(() => restoreSnapshotFile(dbPath, join(snapDir, "private", "capcli.db")))).toBe(DiagCode.E_TXN_TIMEOUT);
      expect(createHash("sha256").update(readFileSync(dbPath)).digest("hex")).toBe(before);
    } finally {
      store.close();
    }
  });
});

describe("persisted mirror fence", () => {
  test("fence survives close and reopen; writes stay fenced", () => {
    const dir = makeDir("fence");
    const store = openLive(dir, { mirror_sync: true });
    store.caches.markMirrorFenced();
    expect(store.caches.mirrorFenced()).toBe(true);
    store.close();
    const reopened = openEngineStore({ dbPath: join(dir, "private", "capcli.db"), policy: { kind: "bootstrap" } });
    try {
      expect(reopened.caches.mirrorFenced()).toBe(true);
      expect(codeOf(() => inImmediateTxn(reopened, () => 1))).toBe(DiagCode.E_MIRROR_FENCED);
      expect(codeOf(() => cancelSignal(reopened, "k", "tenant"))).toBe(DiagCode.E_MIRROR_FENCED);
    } finally {
      reopened.close();
    }
  });

  test("corrupt instance config fails closed on sync write paths", () => {
    const dir = makeDir("corrupt");
    const store = openLive(dir, { mirror_sync: true });
    try {
      withEngineDb(store, "rw", (db) => db.run("UPDATE runtime_meta SET instance_config_json = 'not json' WHERE id = 1"));
      expect(codeOf(() => cancelSignal(store, "k", "tenant"))).toBe(DiagCode.E_MIRROR_FENCED);
      expect(
        codeOf(() =>
          putBlob({
            store,
            bytes: new Uint8Array([1, 2, 3]),
            mime: "text/plain",
            allowedMime: ["text/plain"],
            maxBytes: 100,
            ref: { scope_key: "tenant", ref_kind: "test", ref_id: "test" },
            nowMs: 1_000,
          }),
        ),
      ).toBe(DiagCode.E_MIRROR_FENCED);
      expect(store.caches.mirrorFenced()).toBe(true);
    } finally {
      store.close();
    }
  });

  test("mirror_sync sync grant refuses instead of bypassing ship-before-ack", () => {
    const dir = makeDir("grant");
    const store = openLive(dir, { mirror_sync: true });
    try {
      const code = codeOf(() =>
        grantPermit(store, {
          root_id: "root",
          principal: "human",
          taint: "clean",
          scope_key: "tenant",
          turn_budget: 10,
          rights: [],
          expires_at: 9_999_999,
        }),
      );
      expect(code).toBe(DiagCode.E_MIRROR_FENCED);
    } finally {
      store.close();
    }
  });

  test("freshness TOCTOU: conditional bump conflict fences and persists", async () => {
    const dir = makeDir("toctou");
    const store = openLive(dir, { mirror_sync: true });
    try {
      const head = { epoch: 3, holder_id: "inst_lmo", gen: 0, wal_bytes: 0, base_key: "base/0", heartbeat_ts: 1_000 };
      let calls = 0;
      const binding: MirrorBinding = {
        config: { uri: "s3://bucket/prefix" },
        lease: { head, etag: "etag1" },
        s3: {
          credentials: { accessKeyId: "ak", secretAccessKey: "sk", region: "us-east-1" },
          nowMs: () => 2_000,
          transport: async () => {
            calls += 1;
            if (calls === 1) return { status: 200, headers: { etag: "etag1" }, body: encodeMirrorHeadCore(head) };
            return { status: 412, headers: {}, body: new Uint8Array() };
          },
        },
      };
      await expect(verifyMirrorHeadFreshness(store, binding, 2_000)).rejects.toMatchObject({
        diagnostic: { code: DiagCode.E_MIRROR_FENCED },
      });
      expect(store.caches.mirrorFenced()).toBe(true);
      const persisted = withEngineDb(store, "ro", (db) =>
        db.get<{ mirror_fenced: number }>("SELECT mirror_fenced FROM runtime_meta WHERE id = 1"),
      );
      expect(persisted?.mirror_fenced).toBe(1);
    } finally {
      store.close();
    }
  });
});

describe("outbox authorize and settle", () => {
  const seedOutbox = (store: ReturnType<typeof openLive>): void => {
    inImmediateTxn(store, (db) => {
      db.run(
        "INSERT INTO permits (id, root_id, token_hash, principal, taint, scope_key, rights_json, turn_budget, expires_at) VALUES ('root1', 'root1', 'h1', 'human', 'clean', 'tenant', '[\"*\"]', 100, 100000)",
      );
      db.run(
        "INSERT INTO permits (id, root_id, token_hash, principal, taint, scope_key, rights_json, turn_budget, expires_at) VALUES ('leaf1', 'root1', 'h2', 'agent', 'clean', 'tenant', '[\"*\"]', 100, 100000)",
      );
      db.run(
        "INSERT INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, leased_until, created_at) VALUES ('io1', 'sig1', 'leaf1', 'pay', 'charge', 'tenant', '{}', 'order.done', 'k1', 0, 2, 'in_flight', 50000, 0)",
      );
    });
  };

  test("authorize denies expired leaf, expired root, missing root, expired lease, paused root", () => {
    const dir = makeDir("authz");
    const store = openLive(dir);
    try {
      seedOutbox(store);
      expect(authorizeOutbox(store, "io1", 1_000)).toEqual({ authorized: true, resource_id: "pay" });
      withEngineDb(store, "rw", (db) => db.run("UPDATE permits SET expires_at = 500 WHERE id = 'leaf1'"));
      expect(authorizeOutbox(store, "io1", 1_000).error_code).toBe(DiagCode.E_PERMIT_INVALID);
      withEngineDb(store, "rw", (db) => {
        db.run("UPDATE permits SET expires_at = 100000 WHERE id = 'leaf1'");
        db.run("UPDATE permits SET expires_at = 500 WHERE id = 'root1'");
      });
      expect(authorizeOutbox(store, "io1", 1_000).error_code).toBe(DiagCode.E_PERMIT_INVALID);
      withEngineDb(store, "rw", (db) => {
        db.run("UPDATE permits SET expires_at = 100000, paused_until = 90000 WHERE id = 'root1'");
      });
      expect(authorizeOutbox(store, "io1", 1_000).error_code).toBe(DiagCode.E_THRASH_COOLDOWN);
      withEngineDb(store, "rw", (db) => {
        db.run("UPDATE permits SET paused_until = NULL WHERE id = 'root1'");
        db.run("UPDATE io_outbox SET leased_until = 500 WHERE id = 'io1'");
      });
      expect(authorizeOutbox(store, "io1", 1_000).error_code).toBe(DiagCode.E_LEASE_RECLAIMED);
      withEngineDb(store, "rw", (db) => {
        db.run("UPDATE io_outbox SET leased_until = 50000 WHERE id = 'io1'");
        db.run("UPDATE permits SET root_id = 'ghost' WHERE id = 'leaf1'");
      });
      expect(authorizeOutbox(store, "io1", 1_000).authorized).toBe(false);
    } finally {
      store.close();
    }
  });

  test("settle resurrection and stale generation are refused without side effects", () => {
    const dir = makeDir("settle");
    const store = openLive(dir);
    try {
      seedOutbox(store);
      expect(settleOutboxFromServer(store, { io_id: "io1", status: "done", attempts: 1, leased_until: 50000 }, 1_000)).toBe(false);
      expect(settleOutboxFromServer(store, { io_id: "io1", status: "done", attempts: 2, leased_until: 40000 }, 1_000)).toBe(false);
      expect(settleOutboxFromServer(store, { io_id: "io1", status: "done", attempts: 1, leased_until: 50000 }, 60000)).toBe(false);
      const seqBefore = writeSeq(store);
      expect(settleOutboxFromServer(store, { io_id: "io1", status: "done", attempts: 2, leased_until: 50000 }, 60000)).toBe(true);
      expect(writeSeq(store)).toBeGreaterThan(seqBefore);
      const seqAfter = writeSeq(store);
      expect(settleOutboxFromServer(store, { io_id: "io1", status: "failed", attempts: 2, leased_until: 50000 }, 61000)).toBe(false);
      expect(settleOutboxFromServer(store, { io_id: "io1", status: "done", attempts: 2, leased_until: 50000 }, 61000)).toBe(false);
      expect(writeSeq(store)).toBe(seqAfter);
      const row = withEngineDb(store, "ro", (db) => db.get<{ status: string }>("SELECT status FROM io_outbox WHERE id = 'io1'"));
      expect(row?.status).toBe("done");
      const replies = withEngineDb(store, "ro", (db) =>
        db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM signals WHERE target = 'order.done'"),
      );
      expect(replies?.cnt).toBe(1);
    } finally {
      store.close();
    }
  });
});

describe("repair journal and log tail", () => {
  test("repair writes a journal row at its commit_seq", () => {
    const dir = makeDir("repair");
    const store = openLive(dir);
    try {
      inImmediateTxn(store, (db) => {
        db.run(
          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, last_ts) VALUES ('order', 'tenant', 'ord1', 1, 1, 'clean', '{}', 'quarantined', 0)",
        );
      });
      repairQuarantinedCell(store, "tenant", "order:ord1", false, 5_000);
      const meta = withEngineDb(store, "ro", (db) => db.get<{ commit_seq: number }>("SELECT commit_seq FROM runtime_meta WHERE id = 1"));
      const journal = withEngineDb(store, "ro", (db) =>
        db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM journal WHERE commit_seq = ?", [meta?.commit_seq ?? -1]),
      );
      expect(meta?.commit_seq).toBeGreaterThan(0);
      expect(journal?.cnt).toBe(1);
    } finally {
      store.close();
    }
  });

  test("tail validates limit and never exceeds high_water", () => {
    const dir = makeDir("tail");
    const store = openLive(dir);
    try {
      expect(codeOf(() => handleLogTail(store, { after_seq: 0, limit: 0, mode: "state" }))).toBe(DiagCode.E_CONTRACT_VIOLATION);
      expect(codeOf(() => handleLogTail(store, { after_seq: -1, limit: 10, mode: "state" }))).toBe(DiagCode.E_CONTRACT_VIOLATION);
      const tail = handleLogTail(store, { after_seq: 0, limit: 10, mode: "state" });
      for (const row of tail.entries) expect(row.commit_seq).toBeLessThanOrEqual(tail.high_water_commit_seq);
    } finally {
      store.close();
    }
  });
});

describe("registry cache key poisoning", () => {
  test("cache keys by registry content hash and verifies expected bundle sha", () => {
    const dir = makeDir("registry-cache");
    const store = openLive(dir);
    try {
      const registryJson = (sha: string): string =>
        canonicalizeJcs({
          bundle_sha256: sha,
          limits: { ...DEFAULT_SYSTEM_LIMITS },
          blobs: { ...DEFAULT_SYSTEM_BLOBS },
          cells: {},
          views: {},
          resources: {},
        });
      const shaA = "a".repeat(64);
      const shaB = "b".repeat(64);
      expect(cachedRegistry(store, registryJson(shaA), shaA)?.bundle_sha256).toBe(shaA);
      expect(cachedRegistry(store, registryJson(shaB), shaB)?.bundle_sha256).toBe(shaB);
      expect(codeOf(() => cachedRegistry(store, registryJson(shaB), shaA))).toBe(DiagCode.E_SCHEMA_DRIFT);
      expect(cachedRegistry(store, registryJson(shaA), shaA)?.bundle_sha256).toBe(shaA);
    } finally {
      store.close();
    }
  });
});
