import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DiagCode, type MirrorLease } from "@capcli/protocol";
import { zstdCompressBytes } from "@capcli/runtime";
import { decompressZstBytes } from "../src/bundle-archive.wire.js";
import type { S3Deps } from "../src/driver.types.js";
import { decodeMirrorHeadExtCore, encodeMirrorHeadCore, planMirrorWalClaimCore } from "../src/mirror.core.js";
import { claimMirrorOnBoot, initMirrorSeed, shipWalChunks } from "../src/mirror.wire.js";
import { readS3CredentialsFromEnv } from "../src/s3.wire.js";
import { checkpointSqliteTruncate } from "../src/sqlite-file.wire.js";
import { openEngineStore } from "../src/store-boot.wire.js";
import { disableWalAutocheckpoint, withEngineDb } from "../src/store-txn.core.js";
import { initRuntimeMeta } from "../src/store.wire.js";
import { scanWalCore } from "../src/wal.core.js";

const s3Deps = (): S3Deps => ({ credentials: readS3CredentialsFromEnv(), nowMs: () => 1_700_000_000_000 });

const tmpRoots: string[] = [];
const makeDir = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `capcli-mirror-${label}-`));
  tmpRoots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const CONFIG_JSON = JSON.stringify({
  env: "sim",
  mirror_sync: true,
  topology_mode: "standalone",
  journal_archive_mode: "disabled",
  sim: { mode: "mock" },
  endpoints: {},
  vault: { backend: "plaintext" },
  max_workers: 2,
  profile: "embedded",
  servers: [],
});

interface FakeObject {
  readonly bytes: Uint8Array;
  readonly etag: string;
}

const objects = new Map<string, FakeObject>();
let server: ReturnType<typeof Bun.serve> | null = null;
const savedEnv: Record<string, string | undefined> = {};

const etagOf = (bytes: Uint8Array): string => `"${createHash("sha256").update(bytes).digest("hex")}"`;

beforeEach(() => {
  if (server !== null) return;
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const key = decodeURIComponent(url.pathname.replace(/^\/bucket\//, ""));
      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        const xml = `<ListBucketResult>${keys.map((k) => `<Key>${k}</Key>`).join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`;
        return new Response(xml, { status: 200, headers: { "content-type": "application/xml" } });
      }
      if (req.method === "PUT") {
        const existing = objects.get(key);
        if (req.headers.get("if-none-match") === "*" && existing !== undefined) return new Response("precondition", { status: 412 });
        const ifMatch = req.headers.get("if-match");
        if (ifMatch !== null && existing?.etag !== ifMatch) return new Response("precondition", { status: 412 });
        const bytes = new Uint8Array(await req.arrayBuffer());
        const etag = etagOf(bytes);
        objects.set(key, { bytes, etag });
        return new Response(null, { status: 200, headers: { etag } });
      }
      if (req.method === "GET") {
        const found = objects.get(key);
        if (found === undefined) return new Response("not found", { status: 404 });
        return new Response(new Uint8Array(found.bytes), { status: 200, headers: { etag: found.etag } });
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      return new Response("method", { status: 405 });
    },
  });
  for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_ENDPOINT_URL_S3", "AWS_REGION"])
    savedEnv[name] = process.env[name];
  process.env["AWS_ACCESS_KEY_ID"] = "test-access";
  process.env["AWS_SECRET_ACCESS_KEY"] = "test-secret";
  process.env["AWS_REGION"] = "us-east-1";
});

afterEach(() => {});

const errorCodeOfAsync = async (fn: () => Promise<MirrorLease>): Promise<string> => {
  try {
    await fn();
  } catch (err) {
    if (err instanceof CapcliDomainError) return err.diagnostic.code;
    return err instanceof Error ? err.message : "non-error throw";
  }
  return "no-throw";
};

const makeSourceDb = (label: string): { dbPath: string; store: ReturnType<typeof openEngineStore> } => {
  const dbPath = join(makeDir(label), "capcli.db");
  const store = openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } });
  initRuntimeMeta(store, "inst_mirror", CONFIG_JSON);
  disableWalAutocheckpoint(store);
  return { dbPath, store };
};

const writeHeartbeat = (store: ReturnType<typeof openEngineStore>, ts: number): void => {
  withEngineDb(store, "rw", (db) => db.run("UPDATE runtime_meta SET heartbeat_ts = ? WHERE id = 1", [ts]));
};

const readHeartbeat = (dbPath: string): number => {
  const db = new Database(dbPath, { readonly: true });
  const row = db.query<{ heartbeat_ts: number }, []>("SELECT heartbeat_ts FROM runtime_meta WHERE id = 1").get();
  db.close();
  return row?.heartbeat_ts ?? -1;
};

const headOf = (prefix: string) => {
  const obj = objects.get(`${prefix}/head.json`);
  if (obj === undefined) throw new Error("head missing in fake s3");
  return decodeMirrorHeadExtCore(obj.bytes);
};

describe("wal.core scan", () => {
  test("committed boundary, partial tail, corrupt frame, old head decode", () => {
    const dir = makeDir("scan");
    const dbPath = join(dir, "x.db");
    const db = new Database(dbPath, { create: true });
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (a TEXT); INSERT INTO t VALUES ('one');");
    const wal1 = readFileSync(`${dbPath}-wal`);
    const scan1 = scanWalCore(wal1);
    expect(scan1.status).toBe("ok");
    expect(scan1.committedBytes).toBe(wal1.byteLength);
    expect(scan1.commitCount).toBe(2);
    db.exec("INSERT INTO t VALUES ('two');");
    const wal2 = readFileSync(`${dbPath}-wal`);
    expect(scanWalCore(wal2.subarray(0, wal2.byteLength - 100)).committedBytes).toBe(scan1.committedBytes);
    expect(scanWalCore(wal2.subarray(0, wal2.byteLength - 100)).status).toBe("partial");
    const flipped = Uint8Array.from(wal2);
    flipped[flipped.byteLength - 10] = (flipped[flipped.byteLength - 10] ?? 0) ^ 0xff;
    const corrupt = scanWalCore(flipped);
    expect(corrupt.status).toBe("corrupt");
    expect(corrupt.committedBytes).toBe(scan1.committedBytes);
    db.close();
    const oldHead = decodeMirrorHeadExtCore(
      encodeMirrorHeadCore({ epoch: 3, holder_id: "h", gen: 1, wal_bytes: 10, base_key: "b", heartbeat_ts: 5 }),
    );
    expect(oldHead.wal_salt).toBe(null);
    expect(oldHead.wal_chunks).toEqual([]);
    expect(() => planMirrorWalClaimCore({ ...oldHead, wal_chunks: [{ offset: 5, bytes: 5, sha256: "a".repeat(64) }] }, [])).toThrow();
  });
});

describe("checkpoint result handling", () => {
  test("busy checkpoint throws instead of silently truncating", () => {
    const dir = makeDir("ckpt");
    const dbPath = join(dir, "x.db");
    const writer = new Database(dbPath, { create: true });
    writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (a TEXT); INSERT INTO t VALUES ('one');");
    const reader = new Database(dbPath, { readonly: true });
    reader.exec("BEGIN;");
    reader.query("SELECT * FROM t").all();
    writer.exec("INSERT INTO t VALUES ('two');");
    let code = "no-throw";
    try {
      checkpointSqliteTruncate(dbPath);
    } catch (err) {
      if (err instanceof CapcliDomainError) code = err.diagnostic.code;
      else if (err instanceof Error) code = err.message;
    }
    expect(code).toBe(DiagCode.E_MIRROR_IO);
    reader.exec("ROLLBACK;");
    reader.close();
    checkpointSqliteTruncate(dbPath);
    writer.close();
  }, 20_000);
});

describe("mirror ship and claim over fake s3", () => {
  test("seed, ship committed wal twice, claim restores latest state", async () => {
    const { dbPath, store } = makeSourceDb("happy");
    const config = { uri: `http://127.0.0.1:${server?.port}/bucket/happy` };
    let lease = await initMirrorSeed(config, dbPath, "inst_mirror", 1_000, s3Deps());
    writeHeartbeat(store, 111);
    lease = await shipWalChunks(config, dbPath, lease, 2_000, s3Deps());
    expect(lease.head.wal_bytes).toBeGreaterThan(0);
    writeHeartbeat(store, 222);
    lease = await shipWalChunks(config, dbPath, lease, 3_000, s3Deps());
    const head = headOf("happy");
    expect(head.wal_chunks.length).toBe(2);
    expect(/^[0-9a-f]{8}-[0-9a-f]{8}$/.test(head.wal_salt ?? "")).toBe(true);
    expect(head.wal_chunks.reduce((sum, c) => sum + c.bytes, 0)).toBe(head.wal_bytes);
    store.close();
    const claimPath = join(makeDir("happy-claim"), "capcli.db");
    writeFileSync(claimPath, "stale local bytes");
    const claimed = await claimMirrorOnBoot(config, claimPath, "inst_mirror", 4_000, s3Deps());
    expect(readHeartbeat(claimPath)).toBe(222);
    expect(claimed.head.epoch).toBe(head.epoch + 1);
    expect(claimed.head.wal_bytes).toBe(0);
    openEngineStore({ dbPath: claimPath, policy: { kind: "bootstrap" } }).close();
  });

  test("head without wal metadata still claims", async () => {
    const { dbPath, store } = makeSourceDb("plain");
    const config = { uri: `http://127.0.0.1:${server?.port}/bucket/plain` };
    let lease = await initMirrorSeed(config, dbPath, "inst_mirror", 1_000, s3Deps());
    writeHeartbeat(store, 777);
    lease = await shipWalChunks(config, dbPath, lease, 2_000, s3Deps());
    store.close();
    const plainHead = {
      epoch: lease.head.epoch,
      holder_id: lease.head.holder_id,
      gen: lease.head.gen,
      wal_bytes: lease.head.wal_bytes,
      base_key: lease.head.base_key,
      heartbeat_ts: lease.head.heartbeat_ts,
    };
    const headBytes = encodeMirrorHeadCore(plainHead);
    objects.set("plain/head.json", { bytes: headBytes, etag: etagOf(headBytes) });
    const claimPath = join(makeDir("plain-claim"), "capcli.db");
    await claimMirrorOnBoot(config, claimPath, "inst_mirror", 3_000, s3Deps());
    expect(readHeartbeat(claimPath)).toBe(777);
  });

  test("chunk beyond wal_bytes is ignored on claim", async () => {
    const { dbPath, store } = makeSourceDb("beyond");
    const config = { uri: `http://127.0.0.1:${server?.port}/bucket/beyond` };
    let lease = await initMirrorSeed(config, dbPath, "inst_mirror", 1_000, s3Deps());
    writeHeartbeat(store, 333);
    lease = await shipWalChunks(config, dbPath, lease, 2_000, s3Deps());
    const beyondKey = `beyond/wal/0000000000/${String(lease.head.wal_bytes + 999_999).padStart(16, "0")}.wal.zst`;
    objects.set(beyondKey, { bytes: zstdCompressBytes(new Uint8Array([1, 2, 3])), etag: '"x"' });
    store.close();
    const claimPath = join(makeDir("beyond-claim"), "capcli.db");
    await claimMirrorOnBoot(config, claimPath, "inst_mirror", 3_000, s3Deps());
    expect(readHeartbeat(claimPath)).toBe(333);
  });

  test("missing middle chunk fails loudly and leaves local untouched", async () => {
    const { dbPath, store } = makeSourceDb("missing");
    const config = { uri: `http://127.0.0.1:${server?.port}/bucket/missing` };
    let lease = await initMirrorSeed(config, dbPath, "inst_mirror", 1_000, s3Deps());
    writeHeartbeat(store, 111);
    lease = await shipWalChunks(config, dbPath, lease, 2_000, s3Deps());
    writeHeartbeat(store, 222);
    lease = await shipWalChunks(config, dbPath, lease, 3_000, s3Deps());
    store.close();
    const firstChunkKey = [...objects.keys()].find((k) => k.startsWith("missing/wal/") && k.includes("0000000000000000"));
    if (firstChunkKey === undefined) throw new Error("chunk key not found");
    objects.delete(firstChunkKey);
    const claimPath = join(makeDir("missing-claim"), "capcli.db");
    writeFileSync(claimPath, "local must survive");
    expect(await errorCodeOfAsync(() => claimMirrorOnBoot(config, claimPath, "inst_mirror", 4_000, s3Deps()))).toBe(DiagCode.E_MIRROR_IO);
    expect(readFileSync(claimPath, "utf8")).toBe("local must survive");
  });

  test("bit-flipped chunk is rejected by sha and leaves local untouched", async () => {
    const { dbPath, store } = makeSourceDb("flip");
    const config = { uri: `http://127.0.0.1:${server?.port}/bucket/flip` };
    let lease = await initMirrorSeed(config, dbPath, "inst_mirror", 1_000, s3Deps());
    writeHeartbeat(store, 444);
    lease = await shipWalChunks(config, dbPath, lease, 2_000, s3Deps());
    store.close();
    const chunkKey = [...objects.keys()].find((k) => k.startsWith("flip/wal/"));
    if (chunkKey === undefined) throw new Error("chunk key not found");
    const stored = objects.get(chunkKey);
    if (stored === undefined) throw new Error("chunk missing");
    const raw = Uint8Array.from(decompressZstBytes(stored.bytes));
    raw[raw.byteLength - 5] = (raw[raw.byteLength - 5] ?? 0) ^ 0xff;
    objects.set(chunkKey, { bytes: zstdCompressBytes(raw), etag: '"y"' });
    const claimPath = join(makeDir("flip-claim"), "capcli.db");
    writeFileSync(claimPath, "local must survive");
    expect(await errorCodeOfAsync(() => claimMirrorOnBoot(config, claimPath, "inst_mirror", 3_000, s3Deps()))).toBe(DiagCode.E_MIRROR_IO);
    expect(readFileSync(claimPath, "utf8")).toBe("local must survive");
  });

  test("divergent chunk at next offset fences the shipper", async () => {
    const { dbPath, store } = makeSourceDb("divergent");
    const config = { uri: `http://127.0.0.1:${server?.port}/bucket/divergent` };
    let lease = await initMirrorSeed(config, dbPath, "inst_mirror", 1_000, s3Deps());
    writeHeartbeat(store, 111);
    lease = await shipWalChunks(config, dbPath, lease, 2_000, s3Deps());
    const nextKey = `divergent/wal/0000000000/${String(lease.head.wal_bytes).padStart(16, "0")}.wal.zst`;
    objects.set(nextKey, { bytes: zstdCompressBytes(new Uint8Array([9, 9, 9, 9])), etag: '"z"' });
    writeHeartbeat(store, 222);
    expect(await errorCodeOfAsync(() => shipWalChunks(config, dbPath, lease, 3_000, s3Deps()))).toBe(DiagCode.E_MIRROR_FENCED);
    store.close();
  });

  test("salt reset forces checkpoint resync to a new generation", async () => {
    const { dbPath, store } = makeSourceDb("salt");
    const config = { uri: `http://127.0.0.1:${server?.port}/bucket/salt` };
    let lease = await initMirrorSeed(config, dbPath, "inst_mirror", 1_000, s3Deps());
    writeHeartbeat(store, 111);
    lease = await shipWalChunks(config, dbPath, lease, 2_000, s3Deps());
    const genBefore = lease.head.gen;
    checkpointSqliteTruncate(dbPath);
    writeHeartbeat(store, 555);
    lease = await shipWalChunks(config, dbPath, lease, 3_000, s3Deps());
    expect(lease.head.gen).toBe(genBefore + 1);
    expect(lease.head.wal_bytes).toBe(0);
    store.close();
    const claimPath = join(makeDir("salt-claim"), "capcli.db");
    await claimMirrorOnBoot(config, claimPath, "inst_mirror", 4_000, s3Deps());
    expect(readHeartbeat(claimPath)).toBe(555);
  });
});
