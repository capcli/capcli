import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildViewDefinition, encodeIpcFrame } from "@capcli/protocol";
import { type SqlScalar, type SqliteSession, createIpcSocketTransport, openSqliteDatabase } from "@capcli/runtime";
import { createIpcFrameCodec, createWireClient } from "@capcli/wire";
import { openSqlViewHandle, startSqlViewServer } from "../src/server.wire.js";
import { bindViewScopeParamsCore, buildViewPaginationCore } from "../src/view.wire.js";
import { sanitizeViewRow } from "../src/view.wire.js";

const roots: string[] = [];
const closers: Array<() => void> = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-sqlcov-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const close of closers) close();
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const fakeSession = (): SqliteSession => {
  const db = openSqliteDatabase(join(makeDir(), "view.db"), { create: true });
  closers.push(db.close);
  db.session.exec("CREATE TABLE runtime_meta (id INTEGER PRIMARY KEY, commit_seq INTEGER NOT NULL)");
  db.session.run("INSERT INTO runtime_meta (id, commit_seq) VALUES (1, 3)");
  return db.session;
};

describe("sql view handle injection", () => {
  test("injected session: health/commitSeq/repair not rebuilt", () => {
    const view = openSqlViewHandle({ db: fakeSession() });
    expect(view.commitSeq()).toBe(3);
    expect(view.health()).toEqual({
      ok: true,
      status: "up",
      high_water_commit_seq: 3,
      lag_commit_seq: 0,
      quarantined_count: 0,
      degraded: false,
      rebuilding: false,
    });
    expect(view.repair()).toEqual({ rebuilt: false, high_water_commit_seq: 3, quarantined_count: 0 });
    view.close();
  });
  test("neither dbPath nor db throws", () => {
    expect(() => openSqlViewHandle({})).toThrow("requires dbPath or an injected readonly session");
  });
  test("handleMethod typed dispatch: closed health, identity checks, hostile params fail closed", async () => {
    const server = await startSqlViewServer({ db: fakeSession(), defs: () => ({}) });
    try {
      const hostile: unknown = Reflect.apply(server.handleMethod, server, ["log.snapshot", {}]);
      await expect(hostile).rejects.toThrow("does not serve log.snapshot");
      const proto: unknown = Reflect.apply(server.handleMethod, server, ["__proto__", {}]);
      await expect(proto).rejects.toThrow("does not serve __proto__");
      const nullParams: unknown = Reflect.apply(server.handleMethod, server, ["health", null]);
      await expect(nullParams).rejects.toThrow("params must be an object");
      const health = await server.handleMethod("health", {});
      expect(health).toEqual({
        id: "view",
        ok: true,
        status: "up",
        high_water_commit_seq: 3,
        lag_commit_seq: 0,
        quarantined_count: 0,
        degraded: false,
        rebuilding: false,
      });
      expect((await server.handleMethod("health", { server_id: "view" })).id).toBe("view");
      await expect(server.handleMethod("health", { server_id: "other" })).rejects.toThrow("does not match view");
      await expect(server.handleMethod("health", { server_id: "" })).rejects.toThrow();
      await expect(server.handleMethod("health", { evil: true })).rejects.toThrow('unknown health params key "evil"');
      expect(await server.handleMethod("repair", { provider: "view" })).toEqual({
        rebuilt: false,
        high_water_commit_seq: 3,
        quarantined_count: 0,
      });
      await expect(server.handleMethod("repair", { provider: "other" })).rejects.toThrow("unknown sql view provider other");
      await expect(server.handleMethod("repair", {})).rejects.toThrow();
      await expect(server.handleMethod("repair", { provider: "view", drop_poison: "yes" })).rejects.toThrow();
      await expect(server.handleMethod("repair", { provider: "view", evil: true })).rejects.toThrow('unknown repair params key "evil"');
      await expect(
        server.handleMethod("query.route", { provider: "view", view: "orders", scope_key: "tenant", params: {}, evil: true }),
      ).rejects.toThrow('unknown query.route params key "evil"');
      await expect(
        server.handleMethod("query.route", { provider: "view", view: "orders", scope_key: "tenant", params: {}, limit: 0 }),
      ).rejects.toThrow();
      await expect(
        server.handleMethod("query.route", { provider: "view", view: "orders", scope_key: "tenant", params: {}, def: { evil: true } }),
      ).rejects.toThrow('unknown view def key "evil"');
    } finally {
      await server.stop();
    }
  });
});

describe("socket wire transport", () => {
  test("serve + request round trip, cursor and quarantine files", async () => {
    const dir = makeDir();
    const sock = join(dir, "kernel.sock");
    const transport = createIpcSocketTransport({
      codec: createIpcFrameCodec(),
      kernelSocketPath: sock,
      chanSocketPath: sock,
      dataDir: dir,
      token: "tok1",
    });
    const server = await transport.serve(async (frame) => frame);
    try {
      const frame = encodeIpcFrame({ id: "1", method: "health", params: {} });
      const response = await transport.request(frame);
      expect(response).toEqual(frame);
      expect(await transport.load_cursor()).toBeNull();
      await transport.save_cursor_atomic('{"after_seq":1,"bundle_sha":"abc"}');
      expect(await transport.load_cursor()).toContain("after_seq");
      expect(await transport.count_quarantine()).toBe(0);
      await transport.append_quarantine('{"commit_seq":1,"reason":"x"}');
      await transport.append_quarantine('{"commit_seq":2,"reason":"y"}');
      expect(await transport.count_quarantine()).toBe(2);
      await transport.sleep(1);
    } finally {
      await server.stop();
    }
  });
  test("request to missing socket rejects", async () => {
    const dir = makeDir();
    const transport = createIpcSocketTransport({ codec: createIpcFrameCodec(), kernelSocketPath: join(dir, "missing.sock"), dataDir: dir });
    await expect(transport.request(encodeIpcFrame({ id: "1", method: "health", params: {} }))).rejects.toThrow();
  });
  test("kernel client over served socket", async () => {
    const dir = makeDir();
    const sock = join(dir, "kernel.sock");
    const transport = createIpcSocketTransport({
      codec: createIpcFrameCodec(),
      kernelSocketPath: sock,
      chanSocketPath: sock,
      dataDir: dir,
    });
    const server = await transport.serve(async () =>
      encodeIpcFrame({
        id: "1",
        ok: true,
        result: {
          ok: true,
          status: "up",
          high_water_commit_seq: 3,
          lag_commit_seq: 0,
          quarantined_count: 0,
          degraded: false,
          rebuilding: false,
        },
      }),
    );
    try {
      const client = createWireClient(
        createIpcSocketTransport({ codec: createIpcFrameCodec(), kernelSocketPath: sock, dataDir: dir, token: "tok1" }),
      );
      const health = await client.health();
      expect(health.ok).toBe(true);
      const bare = createWireClient(createIpcSocketTransport({ codec: createIpcFrameCodec(), kernelSocketPath: sock, dataDir: dir }));
      expect((await bare.health()).status).toBe("up");
    } finally {
      await server.stop();
    }
  });
});

describe("view core helpers", () => {
  const entry = {
    key_col: "id",
    optional_params: [],
    columns: [],
    fence_cols: ["id"],
    volatile_cols: [],
    secret_cols: [],
    root_only: false,
  };
  test("buildViewDefinition", () => {
    expect(buildViewDefinition("v1", "SELECT 1", entry)).toEqual({ id: "v1", sql: "SELECT 1", ...entry });
    expect(() => buildViewDefinition("", "SELECT 1", entry)).toThrow("invalid view definition");
  });
  test("param type checks incl json/boolean/string/null and primitive guard", () => {
    const declared = [
      { name: "a", type: "json", optional: false },
      { name: "b", type: "boolean", optional: true },
      { name: "c", type: "string", optional: true },
      { name: "d", type: "int", optional: true },
    ] as const;
    const bound = bindViewScopeParamsCore({ a: null, b: 1, c: "x", d: null }, "tenant", [], [...declared], "v1");
    expect(bound["scope_key"]).toBe("tenant");
    expect(bindViewScopeParamsCore({ a: "text", b: true }, "tenant", [], [...declared], "v1")["a"]).toBe("text");
    expect(() => bindViewScopeParamsCore({ a: { nested: true } }, "tenant", [], [...declared], "v1")).toThrow("must be primitive");
    expect(() => bindViewScopeParamsCore({ a: [1] }, "tenant", [], [...declared], "v1")).toThrow("must be primitive");
    expect(() => bindViewScopeParamsCore({ b: "yes" }, "tenant", [], [...declared], "v1")).toThrow();
  });
  test("pagination limit guard and row sanitization", () => {
    expect(() => buildViewPaginationCore([], 0, "id")).toThrow("positive int");
    expect(() => buildViewPaginationCore([], 1.5, "id")).toThrow("positive int");
    const scalars: Record<string, SqlScalar> = JSON.parse('{"s":"x","n":5,"b":true,"z":null}');
    const row = sanitizeViewRow({
      ...scalars,
      blob: new Uint8Array([104, 105]),
      big: 42n,
      huge: 9_007_199_254_740_993n,
    });
    expect(row["s"]).toBe("x");
    expect(row["n"]).toBe(5);
    expect(row["b"]).toBe(true);
    expect(row["z"]).toBeNull();
    expect(row["blob"]).toBe("aGk=");
    expect(row["big"]).toBe(42);
    expect(row["huge"]).toBe("9007199254740993");
  });
});
