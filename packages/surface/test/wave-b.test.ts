import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { VerbResult } from "@capcli/protocol";
import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, isJcsObject, parseJcs, pickJsonField } from "@capcli/protocol";
import type { RegistryJson } from "@capcli/protocol";
import { resolveStaticInspectTargetCore } from "../src/inspect-target.core.js";
import { createRpcGate, drainActive } from "../src/rpc-gate.wire.js";
import { startRpcSocketServer } from "../src/rpc-socket.wire.js";
import { statusBlockingReasons } from "../src/status-verb.wire.js";

import { openSyncCacheDb } from "../src/sync-cache.wire.js";
import { buildSyncDbConfig } from "../src/sync-options.core.js";
import { pickSourceOf, withSyncCacheRebuildOutcome } from "../src/transport.wire.js";

const roots: string[] = [];
const makeDir = (label: string): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), `capcli-waveb-${label}-`));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("pick over full frame with numeric segments", () => {
  const result: VerbResult = {
    ok: true,
    verb: "query",
    stateModified: false,
    data: { view: "starter" },
    entities: [{ id: "row1", partition_key: "pk1" }],
    syncFrame: {
      kind: "snapshot",
      token: "tok:5",
      text: "",
      json: JSON.stringify({
        entities: [{ id: "row1", partition_key: "pk1" }],
        items: [{ id: "row1", partition_key: "pk1" }],
        kind: "snapshot",
        pagination: { has_more: false, next_cursor: null },
        token: "tok:5",
        view: "starter",
      }),
    },
    nextCommand: "capcli status",
  };
  test("items.0.partition_key traverses arrays", () => {
    expect(pickJsonField(pickSourceOf(result), "items.0.partition_key")).toBe("pk1");
    expect(pickJsonField(pickSourceOf(result), "entities.0.id")).toBe("row1");
  });
  test("frame fields token kind pagination are pickable", () => {
    expect(pickJsonField(pickSourceOf(result), "token")).toBe("tok:5");
    expect(pickJsonField(pickSourceOf(result), "kind")).toBe("snapshot");
    expect(pickJsonField(pickSourceOf(result), "pagination.has_more")).toBe(false);
  });
  test("out of range and non-numeric array segments are not found", () => {
    expect(() => pickJsonField(pickSourceOf(result), "items.1.id")).toThrow(/pick path not found/);
    expect(() => pickJsonField(pickSourceOf(result), "items.length")).toThrow(/pick path not found/);
    expect(() => pickJsonField(pickSourceOf(result), "items.01.id")).toThrow(/pick path not found/);
  });
});

describe("status blocking reasons", () => {
  test("sandbox unavailable blocks invoke", () => {
    expect(statusBlockingReasons(10, "unix:///tmp/x.sock", 0, true, 100_000)).toEqual(["sandbox_unavailable"]);
  });
  test("heartbeat older than freshness window is dispatcher_offline promptly", () => {
    expect(statusBlockingReasons(10, undefined, 100_000, false, 102_400)).toEqual([]);
    expect(statusBlockingReasons(10, undefined, 100_000, false, 102_600)).toEqual(["dispatcher_offline"]);
    expect(statusBlockingReasons(10, undefined, 0, false, 102_600)).toEqual(["dispatcher_offline"]);
  });
});

describe("inspect target validation", () => {
  const registry: RegistryJson = {
    bundle_sha256: "a".repeat(64),
    limits: DEFAULT_SYSTEM_LIMITS,
    blobs: DEFAULT_SYSTEM_BLOBS,
    cells: {
      starter: {
        doc: "starter",
        schema_ver: 1,
        concurrency: { mode: "partitioned", partition_by: "id" },
        indexes: [],
        state_schema: null,
        required_rights: [],
        messages: {},
        subscribes: {},
        refs: [],
        outbound_edges: [],
        transitions: {},
        fixtures: [],
      },
    },
    views: {},
    resources: {},
  };
  test("oversized partition key rejected like emit", () => {
    expect(() => resolveStaticInspectTargetCore(`starter:${"a".repeat(5001)}`, registry)).toThrow(/invalid cell reference/);
    expect(() => resolveStaticInspectTargetCore("starter:bad/key", registry)).toThrow(/invalid cell reference/);
  });
  test("valid partition key resolves to cell_state view", () => {
    expect(resolveStaticInspectTargetCore("starter:ok-key", registry)).toEqual({
      kind: "view",
      viewId: "cell_state",
      params: { cell_type: "starter", partition_key: "ok-key" },
    });
  });
  test("prefixed targets validate ids", () => {
    expect(() => resolveStaticInspectTargetCore("resource:", registry)).toThrow(/invalid inspect target/);
    expect(() => resolveStaticInspectTargetCore(`view:${"a".repeat(5001)}`, registry)).toThrow(/invalid inspect target/);
    expect(() => resolveStaticInspectTargetCore("session:", registry)).toThrow(/invalid inspect target/);
    expect(resolveStaticInspectTargetCore("resource:api_1", registry)).toEqual({ kind: "resource_meta", resourceId: "api_1" });
  });
});

describe("sync cache empty and foreign rebuild", () => {
  test("0-byte cache quarantines with empty_file outcome", () => {
    const dir = makeDir("empty");
    const config = buildSyncDbConfig(dir);
    mkdirSync(dirname(config.dbPath), { recursive: true });
    writeFileSync(config.dbPath, "");
    const db = openSyncCacheDb(config);
    expect(db.getScopeMeta("sc1")).toBe(null);
    const outcome = db.consumeRebuildOutcome();
    expect(outcome?.reason).toBe("empty_file");
    expect(existsSync(outcome?.quarantinePath ?? "")).toBe(true);
    expect(db.consumeRebuildOutcome()).toBe(null);
    db.close();
  });
  test("foreign sqlite cache quarantines instead of silent adoption", () => {
    const dir = makeDir("foreign");
    const config = buildSyncDbConfig(dir);
    mkdirSync(dirname(config.dbPath), { recursive: true });
    const seed = new Database(config.dbPath, { create: true });
    seed.exec("CREATE TABLE other_app (id TEXT); INSERT INTO other_app VALUES ('keep-me')");
    seed.close();
    const db = openSyncCacheDb(config);
    expect(db.getScopeMeta("sc1")).toBe(null);
    const outcome = db.consumeRebuildOutcome();
    expect(outcome?.reason).toBe("foreign_schema: other_app");
    const quarantined = new Database(outcome?.quarantinePath ?? "", { readonly: true });
    expect(quarantined.query("SELECT id FROM other_app").get()).toEqual({ id: "keep-me" });
    quarantined.close();
    db.close();
  });
  test("rebuild outcome lands in result data and frame json exactly once", () => {
    const dir = makeDir("outcome");
    const config = buildSyncDbConfig(dir);
    mkdirSync(dirname(config.dbPath), { recursive: true });
    writeFileSync(config.dbPath, "");
    const handle = openSyncCacheDb(config);
    expect(handle.getScopeMeta("sc1")).toBe(null);
    const deps = { syncDbHandle: handle };
    const base: VerbResult = {
      ok: true,
      verb: "query",
      stateModified: false,
      data: { view: "starter" },
      syncFrame: { kind: "snapshot", token: "t", text: "", json: JSON.stringify({ view: "starter" }) },
      nextCommand: "capcli status",
    };
    const once = withSyncCacheRebuildOutcome(deps, base);
    const rebuilt = once.data["sync_cache_rebuilt"];
    const quarantinePath = isJcsObject(rebuilt) && typeof rebuilt["quarantine_path"] === "string" ? rebuilt["quarantine_path"] : "";
    expect(existsSync(quarantinePath)).toBe(true);
    expect(rebuilt).toEqual({ reason: "empty_file", quarantine_path: quarantinePath });
    const frame = parseJcs(once.syncFrame?.json ?? "{}");
    expect(isJcsObject(frame) ? frame["sync_cache_rebuilt"] : null).toEqual({
      reason: "empty_file",
      quarantine_path: quarantinePath,
    });
    expect(withSyncCacheRebuildOutcome(deps, once)).toBe(once);
    handle.close();
  });
});

describe("rpc socket garbage", () => {
  test("partial frame without newline gets typed error and close within deadline", async () => {
    const dir = makeDir("sock");
    const sockPath = join(dir, "rpc.sock");
    const server = await startRpcSocketServer(
      sockPath,
      async () => JSON.stringify({ ok: true }),
      (msg, code) => JSON.stringify({ error: msg, code: code ?? null }),
      { createGate: createRpcGate, drainActive },
    );
    try {
      const started = Date.now();
      const reply = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("garbage frame held open past deadline")), 12_000);
        void Bun.connect({
          unix: sockPath,
          socket: {
            open(sock) {
              sock.write(new Uint8Array([0x00, 0xff, 0x41, 0x42]));
            },
            data(_sock, chunk) {
              clearTimeout(timer);
              resolve(new TextDecoder().decode(chunk));
            },
            error(_sock, err) {
              clearTimeout(timer);
              reject(err);
            },
          },
        }).catch((err: Error) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      expect(Date.now() - started).toBeLessThan(8_000);
      expect(reply).toContain("rpc frame incomplete");
      expect(reply).toContain("E_CONTRACT_VIOLATION");
    } finally {
      await server.stop();
    }
  }, 15_000);
});
