import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ResolvedViewSpec, type ViewSpec, parseJcs } from "@capcli/protocol";
import { startSqlViewServer, validateViewDefParam } from "../src/server.wire.js";
import { buildViewDefinitionCore } from "../src/view.core.js";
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
  module: "kb",
  visibility: "private",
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

describe("composable module view passthrough", () => {
  test("buildViewDefinitionCore and buildViewDefinition carry module and visibility verbatim", () => {
    expect(buildViewDefinitionCore("kb__node_list", SQL, moduleEntry)).toEqual(moduleDef);
    expect(buildViewDefinition("kb__node_list", SQL, moduleEntry)).toEqual(moduleDef);
    const publicEntry: ViewSpec = { ...moduleEntry, visibility: "public" };
    expect(buildViewDefinitionCore("kb__node_list", SQL, publicEntry)).toEqual({ ...moduleDef, visibility: "public" });
    const { module: _module, visibility: _visibility, ...rootEntry } = moduleEntry;
    const rootDef = buildViewDefinitionCore("node_list", SQL, rootEntry);
    expect(rootDef.module).toBeUndefined();
    expect(rootDef.visibility).toBeUndefined();
    expect(Object.hasOwn(rootDef, "module")).toBe(false);
    expect(Object.hasOwn(rootDef, "visibility")).toBe(false);
  });

  test("validateViewDefParam accepts stamped module defs and rejects unpaired or unqualified stamps", () => {
    expect(validateViewDefParam(parseJcs(JSON.stringify({ ...moduleDef })))).toEqual(moduleDef);
    expect(validateViewDefParam(parseJcs(JSON.stringify({ ...moduleDef, visibility: "public" })))).toEqual({
      ...moduleDef,
      visibility: "public",
    });
    const { visibility: _visibility, ...moduleOnly } = moduleDef;
    expect(() => validateViewDefParam(parseJcs(JSON.stringify(moduleOnly)))).toThrow("module requires visibility");
    const { module: _module, ...visibilityOnly } = moduleDef;
    expect(() => validateViewDefParam(parseJcs(JSON.stringify(visibilityOnly)))).toThrow("visibility requires module");
    expect(() => validateViewDefParam(parseJcs(JSON.stringify({ ...moduleDef, visibility: "isolated" })))).toThrow();
    expect(() => validateViewDefParam(parseJcs(JSON.stringify({ ...moduleDef, module: "wf" })))).toThrow(
      'must be qualified as "wf__<local>"',
    );
    expect(() => validateViewDefParam(parseJcs(JSON.stringify({ ...moduleDef, id: "node_list" })))).toThrow(
      'must be qualified as "kb__<local>"',
    );
    expect(() => validateViewDefParam(parseJcs(JSON.stringify({ ...moduleDef, module: "KB" })))).toThrow("must be a module id");
    expect(() => validateViewDefParam(parseJcs(JSON.stringify({ ...moduleDef, module: "" })))).toThrow();
  });

  test("query.route serves a stamped private module view and rejects a def stamp mismatch", async () => {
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
      });
      expect(viaIpc.items).toEqual(result.items);
      await expect(
        server.query({
          provider: "view",
          view: "kb__node_list",
          scope_key: "tenant",
          params: {},
          def: { ...moduleDef, visibility: "public" },
        }),
      ).rejects.toThrow("does not match the registered view definition");
      const { module: _module, visibility: _visibility, ...unstamped } = moduleDef;
      await expect(
        server.query({ provider: "view", view: "kb__node_list", scope_key: "tenant", params: {}, def: unstamped }),
      ).rejects.toThrow("does not match the registered view definition");
    } finally {
      await server.stop();
    }
  });
});
