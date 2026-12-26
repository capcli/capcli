import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { openEngineStore } from "../src/store-boot.wire.js";
import { readRuntimeMeta } from "../src/store-meta.wire.js";
import { clearHeartbeat, touchHeartbeat } from "../src/store-meta.wire.js";
import { initRuntimeMeta } from "../src/store.wire.js";
import { waitCorrSettled } from "../src/wait.wire.js";

const roots: string[] = [];
const makeDir = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `capcli-waveb-engine-${label}-`));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const CONFIG_JSON = JSON.stringify({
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
});

describe("heartbeat lifecycle", () => {
  test("init seeds heartbeat 0 and clearHeartbeat zeroes a touched heartbeat", () => {
    const store = openEngineStore({ dbPath: join(makeDir("hb"), "capcli.db"), policy: { kind: "bootstrap" } });
    initRuntimeMeta(store, "inst_waveb", CONFIG_JSON);
    expect(readRuntimeMeta(store).heartbeat_ts).toBe(0);
    touchHeartbeat(store, 123_456);
    expect(readRuntimeMeta(store).heartbeat_ts).toBe(123_456);
    clearHeartbeat(store);
    expect(readRuntimeMeta(store).heartbeat_ts).toBe(0);
    store.close();
  });
});

describe("locked database", () => {
  test("locked write fails typed E_TXN_TIMEOUT within busy deadline instead of hanging", () => {
    const dbPath = join(makeDir("locked"), "capcli.db");
    const store = openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } });
    initRuntimeMeta(store, "inst_waveb_locked", CONFIG_JSON);
    const locker = new Database(dbPath);
    locker.exec("BEGIN EXCLUSIVE");
    locker.run("UPDATE runtime_meta SET write_seq = write_seq WHERE id = 1");
    try {
      const started = Date.now();
      let code = "";
      try {
        touchHeartbeat(store, Date.now());
      } catch (err) {
        code = err instanceof CapcliDomainError ? err.diagnostic.code : String(err);
      }
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(code).toBe(DiagCode.E_TXN_TIMEOUT);
    } finally {
      locker.exec("ROLLBACK");
      locker.close();
      store.close();
    }
  }, 10_000);
  test("wait outcome for missing corr settles rejected without hanging", async () => {
    const store = openEngineStore({ dbPath: join(makeDir("wait"), "capcli.db"), policy: { kind: "bootstrap" } });
    initRuntimeMeta(store, "inst_waveb_wait", CONFIG_JSON);
    const outcome = await waitCorrSettled(store, "corr_missing", "*", 300, () => Date.now());
    expect(outcome.status).toBe("rejected");
    store.close();
  });
});
