import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DiagCode, canonicalizeJcs } from "@capcli/protocol";
import { restoreSnapshotFile } from "../src/backup-snapshot.wire.js";
import { busSocketPath, busTokenPath } from "../src/bus.core.js";
import { createKernelBus, readBusToken, writeBusToken } from "../src/bus.wire.js";
import { repairQuarantinedCell } from "../src/cell-repair.wire.js";
import { admitSignalWithoutVaultScanSync } from "../src/dispatch-admit.wire.js";
import type { MirrorBinding } from "../src/driver.types.js";
import { assertInstanceConfigNoDrift, syncInstanceConfigFromFile } from "../src/instance-sync.wire.js";
import { encodeMirrorHeadCore } from "../src/mirror.core.js";
import { assertMirrorFreshForWrite, verifyMirrorHeadFreshness } from "../src/mirror.wire.js";
import { authorizeOutbox } from "../src/outbox.wire.js";
import { openEngineStore } from "../src/store-boot.wire.js";
import { inImmediateTxn, withEngineDb } from "../src/store-txn.wire.js";
import { initRuntimeMeta, readInstanceConfig } from "../src/store.wire.js";

const roots: string[] = [];
const makeDir = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `capcli-dedup4-${label}-`));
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
  initRuntimeMeta(store, "inst_dedup4", configJson(over));
  return store;
};

describe("dedup-4 engine", () => {
  test("copy stores open beside the live lock; restore refuses while live lock held", () => {
    const dir = makeDir("lock");
    const store = openLive(dir);
    try {
      const copy = openEngineStore({ dbPath: join(dir, "private", "supervisor-scratch.db"), policy: { kind: "bootstrap" } });
      copy.close();
      expect(codeOf(() => restoreSnapshotFile(join(dir, "private", "capcli.db"), join(dir, "private", "supervisor-scratch.db")))).toBe(
        DiagCode.E_TXN_TIMEOUT,
      );
    } finally {
      store.close();
    }
  });

  test("instance.json drift fails boot assert; explicit sync reload applies non-env drift only", () => {
    const dir = makeDir("drift");
    const store = openLive(dir);
    try {
      expect(assertInstanceConfigNoDrift(store, dir).max_workers).toBe(2);
      writeFileSync(join(dir, "private", "instance.json"), configJson({ max_workers: 4 }));
      expect(codeOf(() => assertInstanceConfigNoDrift(store, dir))).toBe(DiagCode.E_ENV_MISMATCH);
      expect(syncInstanceConfigFromFile(store, dir).max_workers).toBe(4);
      expect(readInstanceConfig(store).max_workers).toBe(4);
      writeFileSync(join(dir, "private", "instance.json"), configJson({ env: "prod", max_workers: 4 }));
      expect(codeOf(() => syncInstanceConfigFromFile(store, dir))).toBe(DiagCode.E_ENV_MISMATCH);
    } finally {
      store.close();
    }
    expect(codeOf(() => openEngineStore({ dbPath: join(dir, "private", "capcli.db"), policy: { kind: "existing", stateDir: dir } }))).toBe(
      DiagCode.E_ENV_MISMATCH,
    );
    writeFileSync(join(dir, "private", "instance.json"), configJson({ max_workers: 4 }));
    const reopened = openEngineStore({ dbPath: join(dir, "private", "capcli.db"), policy: { kind: "existing", stateDir: dir } });
    reopened.close();
  });

  test("readonly store opens beside the live lock and rejects writes", () => {
    const dir = makeDir("readonly");
    const store = openLive(dir);
    try {
      writeFileSync(join(dir, "private", "instance.json"), configJson());
      const ro = openEngineStore({ dbPath: join(dir, "private", "capcli.db"), policy: { kind: "readonly", stateDir: dir } });
      try {
        expect(readInstanceConfig(ro).max_workers).toBe(2);
        expect(codeOf(() => withEngineDb(ro, "rw", (db) => db.run("UPDATE runtime_meta SET write_seq = 1 WHERE id = 1")))).toBe(
          DiagCode.E_SCHEMA_DRIFT,
        );
      } finally {
        ro.close();
      }
      writeFileSync(join(dir, "private", "instance.json"), configJson({ max_workers: 9 }));
      expect(
        codeOf(() => openEngineStore({ dbPath: join(dir, "private", "capcli.db"), policy: { kind: "readonly", stateDir: dir } })),
      ).toBe(DiagCode.E_ENV_MISMATCH);
      const probe = openEngineStore({
        dbPath: join(dir, "private", "capcli.db"),
        policy: { kind: "readonly", stateDir: dir, allowDrift: true },
      });
      expect(readInstanceConfig(probe).max_workers).toBe(2);
      probe.close();
    } finally {
      store.close();
    }
  });

  test("bus paths and token roundtrip", () => {
    const dir = makeDir("bus");
    expect(busSocketPath(dir)).toBe(`${dir}/private/bus.sock`);
    expect(busTokenPath(dir)).toBe(`${dir}/private/bus.token`);
    expect(readBusToken(dir)).toBeUndefined();
    writeBusToken(dir, "tok123");
    expect(readBusToken(dir)).toBe("tok123");
  });

  test("outbox.authorize checks in_flight, leaf/root revoked and paused", async () => {
    const dir = makeDir("authorize");
    const store = openLive(dir);
    try {
      inImmediateTxn(store, (db) => {
        db.run(
          "INSERT INTO permits (id, root_id, token_hash, principal, taint, scope_key, rights_json, turn_budget) VALUES ('root1', 'root1', 'h1', 'human', 'clean', 'tenant', '[\"*\"]', 100)",
        );
        db.run(
          "INSERT INTO permits (id, root_id, token_hash, principal, taint, scope_key, rights_json, turn_budget) VALUES ('leaf1', 'root1', 'h2', 'agent', 'clean', 'tenant', '[\"*\"]', 100)",
        );
        db.run(
          "INSERT INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, leased_until, created_at) VALUES ('io1', 'sig1', 'leaf1', 'pay', 'charge', 'tenant', '{}', 'order.done', 'k1', 0, 1, 'in_flight', 100000, 0)",
        );
      });
      expect(authorizeOutbox(store, "io1", 1_000)).toEqual({ authorized: true, resource_id: "pay" });
      expect(authorizeOutbox(store, "missing", 1_000).authorized).toBe(false);
      const bus = createKernelBus(store, { stateDir: dir, profile: "embedded", servers: [], nowMs: () => 1_000 });
      expect(await bus.handle("outbox.authorize", { io_id: "io1" }, { rights: ["outbox:claim:pay"] })).toEqual({ authorized: true });
      await expect(bus.handle("outbox.authorize", { io_id: "io1" }, { rights: ["outbox:claim:other"] })).rejects.toMatchObject({
        diagnostic: { code: DiagCode.E_PERMISSION_DENIED },
      });
      const setPermit = (sql: string): void => {
        withEngineDb(store, "immediate", (db) => db.run(sql));
      };
      setPermit("UPDATE permits SET paused_until = 2000 WHERE id = 'leaf1'");
      expect(authorizeOutbox(store, "io1", 1_000).error_code).toBe(DiagCode.E_THRASH_COOLDOWN);
      expect(authorizeOutbox(store, "io1", 2_000).authorized).toBe(true);
      setPermit("UPDATE permits SET paused_until = NULL WHERE id = 'leaf1'");
      setPermit("UPDATE permits SET paused_until = 2000 WHERE id = 'root1'");
      expect(authorizeOutbox(store, "io1", 1_000).error_code).toBe(DiagCode.E_THRASH_COOLDOWN);
      setPermit("UPDATE permits SET paused_until = NULL, revoked_at = 900 WHERE id = 'root1'");
      expect(authorizeOutbox(store, "io1", 1_000).error_code).toBe(DiagCode.E_PERMIT_REVOKED);
      setPermit("UPDATE permits SET revoked_at = NULL WHERE id = 'root1'");
      setPermit("UPDATE permits SET revoked_at = 900 WHERE id = 'leaf1'");
      expect(authorizeOutbox(store, "io1", 1_000).error_code).toBe(DiagCode.E_PERMIT_REVOKED);
      setPermit("UPDATE permits SET revoked_at = NULL WHERE id = 'leaf1'");
      setPermit("UPDATE io_outbox SET status = 'pending' WHERE id = 'io1'");
      expect(authorizeOutbox(store, "io1", 1_000).authorized).toBe(false);
    } finally {
      store.close();
    }
  });

  test("mirror freshness fences on epoch drift and latches writes", async () => {
    const dir = makeDir("mirror");
    const store = openLive(dir, { mirror_sync: true });
    try {
      const head = { epoch: 3, holder_id: "inst_dedup4", gen: 0, wal_bytes: 0, base_key: "base/0", heartbeat_ts: 1_000 };
      const binding = (epoch: number): MirrorBinding => ({
        config: { uri: "s3://bucket/prefix" },
        lease: { head, etag: "etag1" },
        s3: {
          credentials: { accessKeyId: "ak", secretAccessKey: "sk", region: "us-east-1" },
          nowMs: () => 1_000,
          transport: async () => ({ status: 200, headers: { etag: "etag2" }, body: encodeMirrorHeadCore({ ...head, epoch }) }),
        },
      });
      await verifyMirrorHeadFreshness(store, binding(3), 1_000);
      expect(store.caches.mirrorFenced()).toBe(false);
      await expect(verifyMirrorHeadFreshness(store, binding(4), 1_000)).rejects.toMatchObject({
        diagnostic: { code: DiagCode.E_MIRROR_FENCED },
      });
      expect(store.caches.mirrorFenced()).toBe(true);
      await expect(assertMirrorFreshForWrite(store, binding(3), 1_000)).rejects.toMatchObject({
        diagnostic: { code: DiagCode.E_MIRROR_FENCED },
      });
      expect(codeOf(() => repairQuarantinedCell(store, "tenant", "order:ord1", false, 1_000))).toBe(DiagCode.E_MIRROR_FENCED);
      expect(
        codeOf(() =>
          admitSignalWithoutVaultScanSync(
            store,
            {
              target: "order.create",
              payload: {},
              schema: { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} },
              permit_id: "perm1",
              signal_id: "sig1",
              taint: "clean",
              require_clean: false,
              scope_key: "tenant",
            },
            1_000,
          ),
        ),
      ).toBe(DiagCode.E_MIRROR_FENCED);
    } finally {
      store.close();
    }
  });

  test("live mirror_sync without binding fails closed on admit freshness", async () => {
    const dir = makeDir("mirror-nobinding");
    const store = openLive(dir, { mirror_sync: true });
    try {
      await expect(assertMirrorFreshForWrite(store, undefined, 1_000)).rejects.toMatchObject({
        diagnostic: { code: DiagCode.E_MIRROR_FENCED },
      });
      expect(store.caches.mirrorFenced()).toBe(true);
    } finally {
      store.close();
    }
  });
});
