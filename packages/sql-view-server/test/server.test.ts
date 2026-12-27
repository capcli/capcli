import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeIpcFrames, encodeIpcFrame } from "@capcli/protocol";
import type { ResolvedViewEntry } from "@capcli/protocol";
import type { WireClient } from "@capcli/wire";
import { openSqlViewHandle, startSqlViewServer } from "../src/server.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-view-"));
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

const ordersView: ResolvedViewEntry = {
  id: "orders",
  sql: "SELECT partition_key AS id, json_state, taint FROM cells WHERE scope_key = :scope_key AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY id ASC LIMIT :limit",
  keyCol: "id",
  optionalParams: [],
  columns: [],
  fenceCols: ["id"],
  volatileCols: [],
  secretCols: [],
  rootOnly: false,
};

describe("sql-view-server readonly handle", () => {
  test("opens readonly: query works, writes fail, commitSeq/health/repair report", () => {
    const dbPath = seedDb(makeDir());
    const view = openSqlViewHandle({ dbPath });
    try {
      expect(view.commitSeq()).toBe(7);
      expect(view.health()).toMatchObject({ ok: true, status: "up", high_water_commit_seq: 7 });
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
      const rootView: ResolvedViewEntry = { ...ordersView, id: "root_orders", rootOnly: true };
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
      logSnapshot: unused,
      logTail: unused,
      outboxClaim: unused,
      outboxComplete: unused,
      bundleSwap: unused,
      serverRegister: async (req) => {
        registered.push(req);
        return { registered: true, commit_seq: 7 };
      },
      queryRoute: unused,
      health: unused,
      repair: unused,
      vaultScan: unused,
      vaultSecretSet: unused,
      vaultReload: unused,
      vaultCheck: unused,
      webhookAdmit: unused,
      loadCursor: async () => null,
      saveCursorAtomic: async () => undefined,
      appendQuarantine: async () => undefined,
      countQuarantine: async () => 0,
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
      expect(registered[0]).toMatchObject({ id: "view", kind: "sql_view", views: ["orders"] });
      const fresh = await server.query({ provider: "view", view: "orders", scope_key: "tenant", params: {}, min_commit_seq: 7 });
      expect(fresh.items).toHaveLength(2);
      expect(fresh.read_epoch).toBe(7);
      expect(fresh.taint).toBe("untrusted");
      expect(fresh.degraded).toBeUndefined();
      const stale = await server.query({ provider: "view", view: "orders", scope_key: "tenant", params: {}, min_commit_seq: 99 });
      expect(stale.degraded).toBe(true);
      expect(stale.stale_snapshot).toBe(true);
      const health = await server.handleMethod("health", {});
      expect(health).toMatchObject({ ok: true, high_water_commit_seq: 7 });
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
      chanSocketPath: chanPath,
      chanToken: "chan-token-2",
      dataDir: dir,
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
      expect(health).toMatchObject({ id: "h1", ok: true, result: { ok: true, high_water_commit_seq: 7 } });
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
    } finally {
      await server.stop();
    }
  });
});
