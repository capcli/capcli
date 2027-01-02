import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { openSyncCacheDb } from "../src/sync-cache.wire.js";
import { buildSyncDbConfig } from "../src/sync.core.js";

const tmpRoots: string[] = [];
const makeDir = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `capcli-sync-${label}-`));
  tmpRoots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const errorCodeOf = (fn: () => void): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof CapcliDomainError) return err.diagnostic.code;
    return err instanceof Error ? err.message : "non-error throw";
  }
  return "no-throw";
};

const putAndRead = (db: Awaited<ReturnType<typeof openSyncCacheDb>>): void => {
  db.putState(
    { scope: "sc1", command: "inbox", canonical_filters: {}, authz_identity: "human:*", schema_hash: "h1" },
    { scope: "sc1", state_digest: "st1", cas: "1", entities: [{ id: "row1" }], read_epoch: 1, bundle_sha: "b1" },
  );
  expect(db.getBaseline("sc1", "st1")?.entities).toEqual([{ id: "row1" }]);
};

describe("sync cache corruption rebuild", () => {
  test("garbage file is quarantined with bytes intact and fresh cache works", async () => {
    const dir = makeDir("garbage");
    const config = buildSyncDbConfig(dir);
    mkdirSync(dirname(config.db_path), { recursive: true });
    const garbage = new Uint8Array(512).fill(0xab);
    writeFileSync(config.db_path, garbage);
    writeFileSync(`${config.db_path}-wal`, "wal-sidecar-bytes");
    const db = await openSyncCacheDb(config);
    expect(db.getScopeMeta("sc1")).toBe(null);
    const outcome = db.consumeRebuildOutcome();
    expect(outcome?.reason.startsWith("corrupt:")).toBe(true);
    const quarantinePath = outcome?.quarantine_path ?? "";
    expect(quarantinePath.includes(".corrupt-")).toBe(true);
    expect(readFileSync(quarantinePath)).toEqual(Buffer.from(garbage));
    expect(readFileSync(`${quarantinePath}-wal`, "utf8")).toBe("wal-sidecar-bytes");
    putAndRead(db);
    db.close();
    const reopened = await openSyncCacheDb(config);
    expect(reopened.getScopeMeta("sc1")).not.toBe(null);
    expect(reopened.consumeRebuildOutcome()).toBe(null);
    expect(reopened.getBaseline("sc1", "st1")?.entities).toEqual([{ id: "row1" }]);
    reopened.close();
  });

  test("future schema version 99 is quarantined and rebuilt", async () => {
    const dir = makeDir("v99");
    const config = buildSyncDbConfig(dir);
    mkdirSync(dirname(config.db_path), { recursive: true });
    const seed = new Database(config.db_path, { create: true });
    seed.exec("CREATE TABLE baselines (x TEXT); PRAGMA user_version = 99;");
    seed.close();
    const db = await openSyncCacheDb(config);
    expect(db.getScopeMeta("sc1")).toBe(null);
    const outcome = db.consumeRebuildOutcome();
    expect(outcome?.reason).toBe("schema_version_99");
    expect(existsSync(outcome?.quarantine_path ?? "")).toBe(true);
    putAndRead(db);
    db.close();
  });

  test("allow_rebuild=false refuses with E_SCHEMA_DRIFT and leaves file untouched", async () => {
    const dir = makeDir("refuse");
    const config = buildSyncDbConfig(dir);
    mkdirSync(dirname(config.db_path), { recursive: true });
    const garbage = new Uint8Array(256).fill(0xcd);
    writeFileSync(config.db_path, garbage);
    const refusing = await openSyncCacheDb(config, { allow_rebuild: false });
    try {
      expect(errorCodeOf(() => refusing.getScopeMeta("sc1"))).toBe(DiagCode.E_SCHEMA_DRIFT);
    } finally {
      refusing.close();
    }
    expect(readFileSync(config.db_path)).toEqual(Buffer.from(garbage));
    const dir2 = makeDir("refuse99");
    const config2 = { ...buildSyncDbConfig(dir2), allow_rebuild: false };
    mkdirSync(dirname(config2.db_path), { recursive: true });
    const seed = new Database(config2.db_path, { create: true });
    seed.exec("CREATE TABLE baselines (x TEXT); PRAGMA user_version = 99;");
    seed.close();
    const before = readFileSync(config2.db_path);
    const refusing99 = await openSyncCacheDb(config2);
    try {
      expect(errorCodeOf(() => refusing99.getScopeMeta("sc1"))).toBe(DiagCode.E_SCHEMA_DRIFT);
    } finally {
      refusing99.close();
    }
    expect(readFileSync(config2.db_path)).toEqual(before);
  });
});
