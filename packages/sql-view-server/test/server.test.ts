import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeIpcFrames, encodeIpcFrame } from "@capcli/protocol";
import type { ResolvedViewSpec } from "@capcli/protocol";
import { createIpcSocketTransport } from "@capcli/runtime";
import { type WireClient, createIpcFrameCodec } from "@capcli/wire";
import { openSqlViewHandle, startSqlViewServer } from "../src/server.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-view-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const seedDb = (dir: string): string => {
  const dbPath = join(dir, "capcli.db");
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(
    "CREATE TABLE runtime_meta (id INTEGER PRIMARY KEY, write_seq INTEGER NOT NULL DEFAULT 0, commit_seq INTEGER NOT NULL DEFAULT 0); INSERT INTO runtime_meta (id, write_seq, commit_seq) VALUES (1, 7, 7);",
  );
  db.exec(
    "CREATE TABLE cells (cell_type TEXT NOT NULL, scope_key TEXT NOT NULL, partition_key TEXT NOT NULL, json_state TEXT NOT NULL, taint TEXT NOT NULL DEFAULT 'clean')",
  );
  db.run("INSERT INTO cells VALUES ('order', 'tenant', 'ord_1', '{\"total\": 5}', 'clean')");
  db.run("INSERT INTO cells VALUES ('order', 'tenant', 'ord_2', '{\"total\": 9}', 'untrusted')");
  db.run("INSERT INTO cells VALUES ('order', 'other', 'ord_3', '{\"total\": 1}', 'clean')");
  db.close();
  return dbPath;
};

const ordersView: ResolvedViewSpec = {
  id: "orders",
  sql: "SELECT partition_key AS id, json_state, taint FROM cells WHERE scope_key = :scope_key AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY id ASC LIMIT :limit",
  key_col: "id",
  optional_params: [],
  columns: [],
  fence_cols: ["id"],
  volatile_cols: [],
  secret_cols: [],
  root_only: false,
};

describe("sql-view-server readonly handle", () => {
  test("opens readonly: query works, writes fail, commitSeq/health/repair report", () => {
    const dbPath = seedDb(makeDir());
    const view = openSqlViewHandle({ dbPath });
    try {
      expect(view.commitSeq()).toBe(7);
      expect(view.health()).toEqual({
        ok: true,
        status: "up",
        high_water_commit_seq: 7,
        lag_commit_seq: 0,
        quarantined_count: 0,
        degraded: false,
        rebuilding: false,
      });
      const envelope = view.execute(ordersView, { scope_key: "tenant", params: {} });
      expect(envelope.items).toHaveLength(2);
      expect(envelope.read_epoch).toBe(7);
      expect(() => view.db.run("INSERT INTO cells VALUES ('x', 'y', 'z', '{}', 'clean')")).toThrow();
      expect(() => view.db.run("UPDATE runtime_meta SET commit_seq = 99")).toThrow();
      expect(view.commitSeq()).toBe(7);
      const repair = view.repair();
      expect(repair.rebuilt).toBe(true);
      expect(view.commitSeq()).toBe(7);
    } finally {
      view.close();
    }
  });

  test("prefetch envelope and root-only scope denial", async () => {
    const dbPath = seedDb(makeDir());
    const view = openSqlViewHandle({ dbPath });
    try {
      const envelope = await view.prefetch({ def: ordersView, scope_key: "other", params: {} });
      expect(envelope.items).toHaveLength(1);
      const rootView: ResolvedViewSpec = { ...ordersView, id: "root_orders", root_only: true };
      expect(() => view.execute(rootView, { scope_key: "tenant", params: {} })).toThrow();
    } finally {
      view.close();
    }
  });
});

describe("startSqlViewServer query route", () => {
  test("registers, serves query with taint, degraded below min_commit_seq", async () => {
    const dbPath = seedDb(makeDir());
    const registered: unknown[] = [];
    const unused = async (): Promise<never> => {
      throw new Error("unused wire client method");
    };
    const client: WireClient = {
      log_snapshot: unused,
      log_tail: unused,
      outbox_claim: unused,
      outbox_complete: unused,
      outbox_authorize: unused,
      server_register: async (req) => {
        registered.push(req);
        return { registered: true, commit_seq: 7 };
      },
      query_route: unused,
      health: unused,
      repair: unused,
      vault_scan: unused,
      vault_secret_set: unused,
      vault_reload: unused,
      vault_check: unused,
      webhook_admit: unused,
      load_cursor: async () => null,
      save_cursor_atomic: async () => undefined,
      append_quarantine: async () => undefined,
      count_quarantine: async () => 0,
      sleep: async () => undefined,
    };
    const server = await startSqlViewServer({
      dbPath,
      defs: () => ({ orders: ordersView }),
      client,
      minCommitWaitMs: 50,
    });
    try {
      expect(registered).toHaveLength(1);
      expect(registered[0]).toMatchObject({
        id: "view",
        kind: "sql_view",
        views: ["orders"],
        health: {
          ok: true,
          status: "up",
          high_water_commit_seq: 7,
          lag_commit_seq: 0,
          quarantined_count: 0,
          degraded: false,
          rebuilding: false,
        },
      });
      const fresh = await server.query({ provider: "view", view: "orders", scope_key: "tenant", params: {}, min_commit_seq: 7 });
      expect(fresh.items).toHaveLength(2);
      expect(fresh.read_epoch).toBe(7);
      expect(fresh.taint).toBe("untrusted");
      expect(fresh.degraded).toBeUndefined();
      const stale = await server.query({ provider: "view", view: "orders", scope_key: "tenant", params: {}, min_commit_seq: 99 });
      expect(stale.degraded).toBe(true);
      expect(stale.stale_snapshot).toBe(true);
      const health = await server.handleMethod("health", {});
      expect(health).toMatchObject({
        id: "view",
        ok: true,
        status: "up",
        high_water_commit_seq: 7,
        lag_commit_seq: 0,
        quarantined_count: 0,
        degraded: false,
        rebuilding: false,
      });
      const routed = await server.handleMethod("query.route", { provider: "view", view: "orders", scope_key: "tenant", params: {} });
      expect(routed.items).toHaveLength(2);
      expect(routed.read_epoch).toBe(7);
      expect(routed.taint).toBe("untrusted");
      await expect(server.query({ provider: "view", view: "nope", scope_key: "tenant", params: {} })).rejects.toThrow();
    } finally {
      await server.stop();
    }
  });
});

describe("startSqlViewServer chan socket", () => {
  test("health/query/repair served with token; wrong token denied typed", async () => {
    const dir = makeDir();
    const dbPath = seedDb(dir);
    const chanPath = join(dir, "chan.sock");
    const server = await startSqlViewServer({
      dbPath,
      defs: () => ({ orders: ordersView }),
      chan: createIpcSocketTransport({
        codec: createIpcFrameCodec(),
        kernelSocketPath: chanPath,
        chanSocketPath: chanPath,
        dataDir: dir,
        token: "chan-token-2",
      }),
    });
    const rpc = (frame: Uint8Array): Promise<unknown> =>
      new Promise((resolvePromise, rejectPromise) => {
        const socket = createConnection(chanPath);
        let buffer: Uint8Array = new Uint8Array(0);
        const timer = setTimeout(() => rejectPromise(new Error("chan rpc timed out")), 5_000);
        socket.on("connect", () => socket.write(frame));
        socket.on("data", (chunk: Buffer) => {
          const merged = new Uint8Array(buffer.byteLength + chunk.byteLength);
          merged.set(buffer);
          merged.set(chunk, buffer.byteLength);
          buffer = merged;
          const decoded = decodeIpcFrames(buffer);
          if (decoded.values.length >= 1) {
            clearTimeout(timer);
            socket.end();
            resolvePromise(decoded.values[0]);
          }
        });
        socket.on("error", rejectPromise);
      });
    try {
      const health = await rpc(encodeIpcFrame({ id: "h1", method: "health", token: "chan-token-2", params: {} }));
      expect(health).toMatchObject({
        id: "h1",
        ok: true,
        result: {
          id: "view",
          ok: true,
          status: "up",
          high_water_commit_seq: 7,
          lag_commit_seq: 0,
          quarantined_count: 0,
          degraded: false,
          rebuilding: false,
        },
      });
      const query = await rpc(
        encodeIpcFrame({
          id: "q1",
          method: "query.route",
          token: "chan-token-2",
          params: { provider: "view", view: "orders", scope_key: "tenant", params: {} },
        }),
      );
      expect(query).toMatchObject({ id: "q1", ok: true, result: { read_epoch: 7, taint: "untrusted" } });
      const repair = await rpc(encodeIpcFrame({ id: "r1", method: "repair", token: "chan-token-2", params: { provider: "view" } }));
      expect(repair).toMatchObject({ id: "r1", ok: true, result: { rebuilt: true } });
      const denied = await rpc(encodeIpcFrame({ id: "d1", method: "health", token: "wrong", params: {} }));
      expect(denied).toMatchObject({ id: "d1", ok: false, error: { code: "E_PERMISSION_DENIED" } });
      const unserved = await rpc(encodeIpcFrame({ id: "u1", method: "log.snapshot", token: "chan-token-2", params: { mode: "state" } }));
      expect(unserved).toMatchObject({ id: "u1", ok: false, error: { code: "E_CONTRACT_VIOLATION" } });
      const evilHealth = await rpc(encodeIpcFrame({ id: "e1", method: "health", token: "chan-token-2", params: { evil: true } }));
      expect(evilHealth).toMatchObject({ id: "e1", ok: false, error: { code: "E_CONTRACT_VIOLATION" } });
      const wrongRepair = await rpc(encodeIpcFrame({ id: "w1", method: "repair", token: "chan-token-2", params: { provider: "other" } }));
      expect(wrongRepair).toMatchObject({ id: "w1", ok: false, error: { code: "E_CONTRACT_VIOLATION" } });
    } finally {
      await server.stop();
    }
  });
});

describe("sql-view-server read txn lifecycle", () => {
  test("no open read txn after query/health/prefetch/failure: wal_checkpoint(TRUNCATE) unblocked, fresh snapshot next query", async () => {
    const dbPath = seedDb(makeDir());
    const writer = new Database(dbPath);
    const view = openSqlViewHandle({ dbPath });
    try {
      writer.run("INSERT INTO cells VALUES ('order', 'tenant', 'ord_4', '{\"total\": 3}', 'clean')");
      writer.run("UPDATE runtime_meta SET write_seq = 8, commit_seq = 8 WHERE id = 1");
      const envelope = view.execute(ordersView, { scope_key: "tenant", params: {} });
      expect(envelope.items).toHaveLength(3);
      expect(envelope.read_epoch).toBe(8);
      expect(view.commitSeq()).toBe(8);
      expect(view.health().high_water_commit_seq).toBe(8);
      expect((await view.prefetch({ def: ordersView, scope_key: "tenant", params: {} })).items).toHaveLength(3);
      expect(writer.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0, log: 0 });
      const broken: ResolvedViewSpec = { ...ordersView, id: "broken", sql: "SELECT nope FROM missing_table LIMIT :limit" };
      expect(() => view.execute(broken, { scope_key: "tenant", params: {} })).toThrow();
      writer.run("INSERT INTO cells VALUES ('order', 'tenant', 'ord_5', '{\"total\": 4}', 'clean')");
      writer.run("UPDATE runtime_meta SET write_seq = 9, commit_seq = 9 WHERE id = 1");
      expect(writer.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0, log: 0 });
      const fresh = view.execute(ordersView, { scope_key: "tenant", params: {} });
      expect(fresh.items).toHaveLength(4);
      expect(fresh.read_epoch).toBe(9);
      expect(writer.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0, log: 0 });
    } finally {
      view.close();
      writer.close();
    }
  });

  test("failed registration releases chan socket and view handle", async () => {
    const dir = makeDir();
    const dbPath = seedDb(dir);
    const chanPath = join(dir, "chan.sock");
    const unused = async (): Promise<never> => {
      throw new Error("unused wire client method");
    };
    const failingClient: WireClient = {
      log_snapshot: unused,
      log_tail: unused,
      outbox_claim: unused,
      outbox_complete: unused,
      outbox_authorize: unused,
      server_register: async () => {
        throw new Error("kernel refused registration");
      },
      query_route: unused,
      health: unused,
      repair: unused,
      vault_scan: unused,
      vault_secret_set: unused,
      vault_reload: unused,
      vault_check: unused,
      webhook_admit: unused,
      load_cursor: async () => null,
      save_cursor_atomic: async () => undefined,
      append_quarantine: async () => undefined,
      count_quarantine: async () => 0,
      sleep: async () => undefined,
    };
    await expect(
      startSqlViewServer({
        dbPath,
        defs: () => ({ orders: ordersView }),
        client: failingClient,
        chan: createIpcSocketTransport({
          codec: createIpcFrameCodec(),
          kernelSocketPath: chanPath,
          chanSocketPath: chanPath,
          dataDir: dir,
        }),
      }),
    ).rejects.toThrow("kernel refused registration");
    const server = await startSqlViewServer({
      dbPath,
      defs: () => ({ orders: ordersView }),
      chan: createIpcSocketTransport({ codec: createIpcFrameCodec(), kernelSocketPath: chanPath, chanSocketPath: chanPath, dataDir: dir }),
    });
    try {
      const health = await server.handleMethod("health", {});
      expect(health).toMatchObject({
        id: "view",
        ok: true,
        status: "up",
        high_water_commit_seq: 7,
        lag_commit_seq: 0,
        quarantined_count: 0,
        degraded: false,
        rebuilding: false,
      });
    } finally {
      await server.stop();
    }
  });
});
