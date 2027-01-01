import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectInspectCorr } from "../src/inspect.core.js";
import { mergeBoundaryPaginationCore } from "../src/jcs-payload.core.js";
import { openSyncCacheDb } from "../src/sync-cache.wire.js";
import type { SurfaceSyncDbConfig } from "../src/transport.types.js";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("pagination boundary merge", () => {
  test("boundary truncation overrides has_more false with boundary cursor", () => {
    const json = JSON.stringify({ entities: [], boundary: { shown: 2, total: 9, has_more: true, after: "key_2" } });
    expect(mergeBoundaryPaginationCore(json, { has_more: false, next_cursor: null })).toEqual({ has_more: true, next_cursor: "key_2" });
  });
  test("no boundary keeps sql pagination", () => {
    expect(mergeBoundaryPaginationCore("{}", { has_more: true, next_cursor: "k" })).toEqual({ has_more: true, next_cursor: "k" });
    const done = JSON.stringify({ boundary: { shown: 2, total: 2, has_more: false, after: null } });
    expect(mergeBoundaryPaginationCore(done, { has_more: false, next_cursor: null })).toEqual({ has_more: false, next_cursor: null });
  });
});

describe("inspect corr pending signals", () => {
  test("admitted-unturned corr projects pending signals with no turns", () => {
    const res = projectInspectCorr("corr_1", [], null, [
      {
        signalId: "s1",
        target: "escrow_order:ord.checkout_submitted",
        status: "leased",
        attempts: 1,
        deliverAt: 10,
        leasedUntil: 30010,
      },
      { signalId: "s2", target: "ledger:ord.commit", status: "queued", attempts: 0, deliverAt: 10, leasedUntil: null },
    ]);
    expect(res.turns).toEqual([]);
    expect(res.pending_signals.map((s) => s.signal_id)).toEqual(["s1", "s2"]);
    expect(res.pending_signals[0]?.leased_until).toBe(30010);
  });
});

describe("sync cache corruption", () => {
  const config = (dir: string): SurfaceSyncDbConfig => ({
    dbPath: join(dir, "sync.db"),
    hmacKeyPath: join(dir, "hmac.key"),
    maxBaselinesPerScope: 4,
    protocolVer: 1,
  });
  test("garbage sync cache quarantines and rebuilds on open, lazy absent open creates nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-wave2b-sync-"));
    roots.push(dir);
    const handle = await openSyncCacheDb(config(dir));
    expect(existsSync(join(dir, "sync.db"))).toBe(false);
    handle.close();
    writeFileSync(join(dir, "sync.db"), "garbage-not-sqlite........");
    const rebuilt = await openSyncCacheDb(config(dir));
    expect(rebuilt.getScopeMeta("scope")).toBeNull();
    expect(rebuilt.consumeRebuildOutcome()).not.toBeNull();
    rebuilt.close();
    expect(readdirSync(dir).some((n) => n.includes(".corrupt-"))).toBe(true);
  });
  test("quarantine accumulation is capped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-wave2b-sync-cap-"));
    roots.push(dir);
    for (let i = 0; i < 6; i += 1) {
      writeFileSync(join(dir, "sync.db"), `garbage-${i}-not-sqlite......`);
      const handle = await openSyncCacheDb(config(dir));
      handle.getScopeMeta("scope");
      handle.close();
    }
    const quarantines = readdirSync(dir).filter((n) => n.includes(".corrupt-") && !n.endsWith("-wal") && !n.endsWith("-shm"));
    expect(quarantines.length).toBeLessThanOrEqual(3);
  });
});
