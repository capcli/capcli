import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ResolvedViewSpec, type ViewSpec, parseJcs, resolvedViewSpecOfJcsCore } from "@capcli/protocol";
import { startSqlViewServer } from "../src/server.wire.js";
import { buildViewDefinition } from "../src/view.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-view-module-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const SQL = "SELECT partition_key AS id, json_state, taint FROM cells WHERE scope_key = :scope_key ORDER BY id ASC LIMIT :limit";

const moduleEntry: ViewSpec = {
  key_col: "id",
  key_cell: "kb__node",
  optional_params: [],
  columns: [],
  fence_cols: ["id"],
  volatile_cols: [],
  secret_cols: [],
  root_only: false,
};

const moduleDef: ResolvedViewSpec = { id: "kb__node_list", sql: SQL, ...moduleEntry };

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
  db.run("INSERT INTO cells VALUES ('kb__node', 'tenant', 'node_1', '{\"title\": \"a\"}', 'clean')");
  db.close();
  return dbPath;
};

describe("composable module view without input stamps", () => {
  test("buildViewDefinition carries the unstamped entry verbatim", () => {
    expect(buildViewDefinition("kb__node_list", SQL, moduleEntry)).toEqual(moduleDef);
    const rootDef = buildViewDefinition("node_list", SQL, moduleEntry);
    expect(Object.hasOwn(rootDef, "module")).toBe(false);
    expect(Object.hasOwn(rootDef, "visibility")).toBe(false);
  });

  test("resolvedViewSpecOfJcsCore accepts unstamped defs and rejects module stamps", () => {
    expect(resolvedViewSpecOfJcsCore(parseJcs(JSON.stringify({ ...moduleDef })))).toEqual(moduleDef);
    expect(() => resolvedViewSpecOfJcsCore(parseJcs(JSON.stringify({ ...moduleDef, module: "kb" })))).toThrow(
      'unknown view def key "module"',
    );
    expect(() => resolvedViewSpecOfJcsCore(parseJcs(JSON.stringify({ ...moduleDef, visibility: "private" })))).toThrow(
      'unknown view def key "visibility"',
    );
  });

  test("query.route serves a module view and rejects def mismatch and stamped defs", async () => {
    const server = await startSqlViewServer({ dbPath: seedDb(makeDir()), defs: () => ({ kb__node_list: moduleDef }) });
    try {
      const result = await server.query({
        provider: "view",
        view: "kb__node_list",
        scope_key: "tenant",
        params: {},
        def: moduleDef,
      });
      expect(result.items).toEqual([{ id: "node_1", json_state: '{"title": "a"}', taint: "clean" }]);
      expect(result.read_epoch).toBe(7);
      const viaIpc = await server.handleMethod("query.route", {
        provider: "view",
        view: "kb__node_list",
        scope_key: "tenant",
        params: {},
        def: {
          id: "kb__node_list",
          sql: SQL,
          key_col: "id",
          key_cell: "kb__node",
          optional_params: [],
          columns: [],
          fence_cols: ["id"],
          volatile_cols: [],
          secret_cols: [],
          root_only: false,
        },
      });
      expect(viaIpc.items).toEqual(result.items);
      await expect(
        server.handleMethod("query.route", {
          provider: "view",
          view: "kb__node_list",
          scope_key: "tenant",
          params: {},
          def: {
            id: "kb__node_list",
            module: "kb",
            visibility: "private",
            sql: SQL,
            key_col: "id",
            key_cell: "kb__node",
            optional_params: [],
            columns: [],
            fence_cols: ["id"],
            volatile_cols: [],
            secret_cols: [],
            root_only: false,
          },
        }),
      ).rejects.toThrow('unknown view def key "module"');
      await expect(
        server.query({
          provider: "view",
          view: "kb__node_list",
          scope_key: "tenant",
          params: {},
          def: { ...moduleDef, root_only: true },
        }),
      ).rejects.toThrow("does not match the registered view definition");
    } finally {
      await server.stop();
    }
  });
});
