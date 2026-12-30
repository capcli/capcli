import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResolvedViewSpec } from "@capcli/protocol";
import { openSqliteDatabase } from "@capcli/runtime";
import { openSqlViewHandle, startSqlViewServer } from "../src/server.wire.js";
import { executeReadonlyViewQuery } from "../src/view-table.wire.js";
import { executeViewQuery } from "../src/view.wire.js";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const seedDb = (rows: number): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-view-worker-c-"));
  roots.push(dir);
  const dbPath = join(dir, "capcli.db");
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(
    "CREATE TABLE runtime_meta (id INTEGER PRIMARY KEY, write_seq INTEGER NOT NULL DEFAULT 0, commit_seq INTEGER NOT NULL DEFAULT 0); INSERT INTO runtime_meta (id, write_seq, commit_seq) VALUES (1, 7, 7);",
  );
  db.exec(
    "CREATE TABLE cells (cell_type TEXT NOT NULL, scope_key TEXT NOT NULL, partition_key TEXT NOT NULL, json_state TEXT NOT NULL, taint TEXT NOT NULL DEFAULT 'clean')",
  );
  db.exec("CREATE TABLE pending_applies (id TEXT PRIMARY KEY)");
  for (let i = 0; i < rows; i += 1) {
    db.run("INSERT INTO cells VALUES ('order', 'tenant', ?, ?, 'clean')", [
      `ord_${String(i).padStart(4, "0")}`,
      JSON.stringify({ secret: `s${i}` }),
    ]);
  }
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
  secret_cols: ["json_state"],
  root_only: false,
};

describe("worker c sql-view regressions", () => {
  test("P1-13 caller def arbitrary SQL rejected, registered def only", async () => {
    const server = await startSqlViewServer({ dbPath: seedDb(2), defs: () => ({ orders: ordersView }) });
    try {
      const evil: ResolvedViewSpec = {
        ...ordersView,
        sql: "SELECT partition_key AS id, json_state, taint FROM cells ORDER BY id ASC LIMIT :limit",
        secret_cols: [],
      };
      await expect(server.query({ provider: "view", view: "orders", scope_key: "tenant", params: {}, def: evil })).rejects.toThrow(
        "does not match the registered",
      );
      await expect(server.query({ provider: "view", view: "toString", scope_key: "tenant", params: {} })).rejects.toThrow(
        "unknown sql view",
      );
      const ok = await server.query({ provider: "view", view: "orders", scope_key: "tenant", params: {}, def: ordersView });
      expect(ok.items).toHaveLength(2);
      expect(ok.items[0]).not.toHaveProperty("json_state");
    } finally {
      await server.stop();
    }
  });

  test("P1-13 secret_cols stripped and limit capped at frozen max", () => {
    const view = openSqlViewHandle({ dbPath: seedDb(205) });
    try {
      const envelope = view.execute(ordersView, { scope_key: "tenant", params: {}, limit: 10_000 });
      expect(envelope.items).toHaveLength(200);
      expect(envelope.pagination.has_more).toBe(true);
      expect(envelope.items.every((item) => !("json_state" in item))).toBe(true);
      expect(() => view.execute(ordersView, { scope_key: "tenant", params: {}, limit: 0 })).toThrow("positive integer");
      expect(() => view.execute(ordersView, { scope_key: "tenant", params: {}, limit: -5 })).toThrow("positive integer");
    } finally {
      view.close();
    }
  });

  test("P1-13 write SQL rejected and read txn restores query_only on writable session", () => {
    const dbPath = seedDb(1);
    const raw = new Database(dbPath);
    const opened = openSqliteDatabase(dbPath);
    const session = opened.session;
    try {
      const writeDef: ResolvedViewSpec = { ...ordersView, sql: "DELETE FROM cells WHERE scope_key = :scope_key" };
      expect(() => executeViewQuery(session, writeDef, { scope_key: "tenant", params: {} })).toThrow("single readonly SELECT");
      expect(() =>
        executeReadonlyViewQuery({
          db: session,
          sql: "INSERT INTO cells VALUES ('x', 'tenant', 'ord_x', '{}', 'clean')",
          params: {},
          limit: 10,
        }),
      ).toThrow();
      expect(raw.query("SELECT COUNT(*) AS n FROM cells").get()).toEqual({ n: 1 });
      raw.run("INSERT INTO cells VALUES ('order', 'tenant', 'ord_9', '{}', 'clean')");
      expect(raw.query("SELECT COUNT(*) AS n FROM cells").get()).toEqual({ n: 2 });
      const rootDef: ResolvedViewSpec = {
        ...ordersView,
        id: "pending",
        sql: 'SELECT id FROM "pending_applies" ORDER BY id ASC LIMIT :limit',
        secret_cols: [],
      };
      expect(() => executeViewQuery(session, rootDef, { scope_key: "tenant", params: {} })).toThrow("root-only");
    } finally {
      opened.close();
      raw.close();
    }
  });
});
