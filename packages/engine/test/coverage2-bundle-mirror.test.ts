import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type MirrorConfig, type MirrorLease, decodeUtf8, utf8Bytes } from "@capcli/protocol";
import { sha256Bytes, zstdCompressBytes, zstdDecompressBytesCapped } from "@capcli/runtime";
import { compressBundleCells, unpackBundleZst } from "../src/bundle-archive.wire.js";
import type { S3Deps, S3TransportFn } from "../src/driver.types.js";
import {
  claimMirrorOnBoot,
  flushMirrorCheckpoint,
  initMirrorSeed,
  pushRestoredMirrorSnapshot,
  refreshMirrorHeartbeat,
  shipWalChunks,
} from "../src/mirror.wire.js";
import { openEngineStore } from "../src/store-boot.wire.js";
import { disableWalAutocheckpoint, withEngineDb } from "../src/store-txn.wire.js";
import { initRuntimeMeta } from "../src/store.wire.js";

const cleanup = (dir: string): void => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
};
const makeDir = (): string => mkdtempSync(join(tmpdir(), "capcli-test-bundle-mirror-"));

const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
};
const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
};
interface RawEntry {
  readonly name: string;
  readonly body: Uint8Array;
}
const rawArchive = (entries: readonly RawEntry[], count: number, magic = "CAPBNDL", version = 2): Uint8Array => {
  const parts: Uint8Array[] = [utf8Bytes(magic), new Uint8Array([version]), u32(count)];
  for (const entry of entries) {
    const nameBytes = utf8Bytes(entry.name);
    parts.push(u32(nameBytes.byteLength), nameBytes, u32(entry.body.byteLength), entry.body);
  }
  return zstdCompressBytes(concat(parts));
};

describe("bundle archive", () => {
  test("roundtrip preserves sorted entries and root join", () => {
    const packed = compressBundleCells({
      "views/v.sql": utf8Bytes("SELECT 1"),
      "registry.json": utf8Bytes("{}"),
      "cells/order.js": utf8Bytes("export {}"),
    });
    const root = resolve("/tmp/bundle-root");
    const unpacked = unpackBundleZst(packed, "/tmp/bundle-root");
    expect(unpacked.format).toBe("v2");
    expect(unpacked.root).toBe(root);
    expect(unpacked.files.map((file) => file.entryPath)).toEqual(["cells/order.js", "registry.json", "views/v.sql"]);
    expect(unpacked.files.map((file) => file.filePath)).toEqual([
      join(root, "cells", "order.js"),
      join(root, "registry.json"),
      join(root, "views", "v.sql"),
    ]);
    expect(decodeUtf8(unpacked.files[2]?.bytes ?? new Uint8Array())).toBe("SELECT 1");
    expect(unpackBundleZst(compressBundleCells({}), "/tmp/empty").files).toEqual([]);
  });

  test("compress rejects fold duplicates, device names, too many files", () => {
    expect(() => compressBundleCells({ "A.txt": utf8Bytes("a"), "a.txt": utf8Bytes("b") })).toThrow("not portable");
    expect(() => compressBundleCells({ "CON.txt": utf8Bytes("a") })).toThrow("not portable");
    expect(() => compressBundleCells({ "trailing.": utf8Bytes("a") })).toThrow("not portable");
    const many: Record<string, Uint8Array> = {};
    for (let i = 0; i < 1025; i += 1) many[`f${String(i).padStart(4, "0")}.txt`] = utf8Bytes("x");
    expect(() => compressBundleCells(many)).toThrow("exceeds 1024 entries");
  });

  test("unpack rejects crafted corrupt archives", () => {
    const one: RawEntry[] = [{ name: "a.txt", body: utf8Bytes("hello") }];
    expect(() => unpackBundleZst(rawArchive(one, 1, "XXXXXXX"), "/tmp/x")).toThrow("expected CAPBNDL v2");
    expect(() => unpackBundleZst(rawArchive(one, 1, "CAPBNDL", 9), "/tmp/x")).toThrow("unsupported bundle archive version 9");
    expect(() => unpackBundleZst(rawArchive(one, 2000), "/tmp/x")).toThrow("exceeds 1024 entries");
    expect(() => unpackBundleZst(rawArchive(one, 2), "/tmp/x")).toThrow("entry count mismatch");
    expect(() =>
      unpackBundleZst(
        rawArchive(
          [
            { name: "b.txt", body: utf8Bytes("1") },
            { name: "a.txt", body: utf8Bytes("2") },
          ],
          2,
        ),
        "/tmp/x",
      ),
    ).toThrow("not sorted");
    expect(() =>
      unpackBundleZst(
        rawArchive(
          [
            { name: "A.txt", body: utf8Bytes("1") },
            { name: "a.txt", body: utf8Bytes("2") },
          ],
          2,
        ),
        "/tmp/x",
      ),
    ).toThrow("duplicate bundle archive entry");
    expect(() => unpackBundleZst(rawArchive([{ name: "CON.txt", body: utf8Bytes("1") }], 1), "/tmp/x")).toThrow("not portable");
  });

  test("unpack rejects truncated entry framing", () => {
    const header = concat([utf8Bytes("CAPBNDL"), new Uint8Array([2]), u32(1)]);
    const nameLenOnly = zstdCompressBytes(concat([header, u32(50), utf8Bytes("ab")]));
    expect(() => unpackBundleZst(nameLenOnly, "/tmp/x")).toThrow("corrupt archive entry name");
    const bodyLenOnly = zstdCompressBytes(concat([header, u32(5), utf8Bytes("a.txt"), u32(500), utf8Bytes("hi")]));
    expect(() => unpackBundleZst(bodyLenOnly, "/tmp/x")).toThrow("corrupt archive entry body");
    const noCount = zstdCompressBytes(concat([utf8Bytes("CAPBNDL"), new Uint8Array([2]), new Uint8Array([0, 0])]));
    expect(() => unpackBundleZst(noCount, "/tmp/x")).toThrow("truncated bundle archive");
    const emptyName = zstdCompressBytes(concat([header, u32(0), u32(0)]));
    expect(() => unpackBundleZst(emptyName, "/tmp/x")).toThrow();
  });

  test("frame validation: trailing garbage, bad magic, corrupt payload", () => {
    const packed = compressBundleCells({ "a.txt": utf8Bytes("hello") });
    const trailing = concat([packed, new Uint8Array([1, 2, 3])]);
    expect(() => unpackBundleZst(trailing, "/tmp/x")).toThrow("trailing garbage after zstd frame");
    expect(() => unpackBundleZst(utf8Bytes("not zstd at all, plain bytes"), "/tmp/x")).toThrow("trailing garbage");
    expect(() => unpackBundleZst(new Uint8Array([0x28, 0xb5]), "/tmp/x")).toThrow("trailing garbage");
    expect(() => unpackBundleZst(packed.subarray(0, packed.byteLength - 3), "/tmp/x")).toThrow("trailing garbage");
  });

  test("zstdDecompressBytesCapped caps and corruption", () => {
    const packed = zstdCompressBytes(utf8Bytes("x".repeat(5000)));
    expect(decodeUtf8(zstdDecompressBytesCapped(packed, 10_000))).toBe("x".repeat(5000));
    expect(() => zstdDecompressBytesCapped(packed, 100)).toThrow("decompressed bytes exceed 100");
    expect(() => zstdDecompressBytesCapped(utf8Bytes("garbage bytes not zstd"), 2_147_483_647)).toThrow();
  });
});

interface FakeObject {
  readonly bytes: Uint8Array;
  readonly etag: string;
}
interface FakeFlags {
  omitEtag: boolean;
  vanishOn412: boolean;
}
interface FakeS3 {
  readonly deps: S3Deps;
  readonly objects: Map<string, FakeObject>;
  readonly flags: FakeFlags;
}
type TransportReq = Parameters<S3TransportFn>[0];
type TransportRes = Awaited<ReturnType<S3TransportFn>>;
const listResponse = (objects: Map<string, FakeObject>, url: URL): TransportRes => {
  const prefix = url.searchParams.get("prefix") ?? "";
  const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  const xml = `<ListBucketResult>${keys.map((k) => `<Key>${k}</Key>`).join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`;
  return { status: 200, headers: {}, body: utf8Bytes(xml) };
};
const putResponse = (objects: Map<string, FakeObject>, flags: FakeFlags, key: string, req: TransportReq): TransportRes => {
  const existing = objects.get(key);
  if (req.headers["if-none-match"] === "*" && existing !== undefined) return { status: 412, headers: {}, body: new Uint8Array() };
  const ifMatch = req.headers["if-match"];
  if (ifMatch !== undefined && existing?.etag !== ifMatch) return { status: 412, headers: {}, body: new Uint8Array() };
  const bytes = req.body ?? new Uint8Array();
  const etag = `"${sha256Bytes(bytes)}"`;
  objects.set(key, { bytes, etag });
  return { status: 200, headers: flags.omitEtag ? {} : { etag }, body: new Uint8Array() };
};
const getResponse = (objects: Map<string, FakeObject>, flags: FakeFlags, key: string): TransportRes => {
  const found = objects.get(key);
  if (found === undefined || flags.vanishOn412) return { status: 404, headers: {}, body: new Uint8Array() };
  return { status: 200, headers: { etag: found.etag }, body: found.bytes };
};
const makeFakeS3 = (): FakeS3 => {
  const objects = new Map<string, FakeObject>();
  const flags: FakeFlags = { omitEtag: false, vanishOn412: false };
  const transport: S3TransportFn = async (req) => {
    const url = new URL(req.url);
    const key = decodeURIComponent(url.pathname.replace(/^\/bucket\//, ""));
    if (req.method === "GET" && url.searchParams.get("list-type") === "2") return listResponse(objects, url);
    if (req.method === "PUT") return putResponse(objects, flags, key, req);
    if (req.method === "GET") return getResponse(objects, flags, key);
    if (req.method === "DELETE") objects.delete(key);
    return { status: req.method === "DELETE" ? 204 : 405, headers: {}, body: new Uint8Array() };
  };
  return {
    objects,
    flags,
    deps: {
      credentials: {
        accessKeyId: "test-access",
        secretAccessKey: "test-secret-value",
        region: "us-east-1",
        endpoint: "http://127.0.0.1:9",
      },
      nowMs: () => 1_700_000_000_000,
      transport,
    },
  };
};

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
const CFG: MirrorConfig = { uri: "s3://bucket/mirror", region: "us-east-1", sync: true };

const makeSourceDb = (dir: string): { dbPath: string; store: ReturnType<typeof openEngineStore> } => {
  const dbPath = join(dir, "capcli.db");
  const store = openEngineStore({ dbPath, policy: { kind: "bootstrap" } });
  initRuntimeMeta(store, "inst_mirror", CONFIG_JSON);
  disableWalAutocheckpoint(store);
  return { dbPath, store };
};
const writeHeartbeat = (store: ReturnType<typeof openEngineStore>, ts: number): void => {
  withEngineDb(store, "rw", (db) => {
    db.run("UPDATE runtime_meta SET heartbeat_ts = ? WHERE id = 1", [ts]);
  });
};

describe("mirror lifecycle over fake s3", () => {
  test("seed, heartbeat, ship wal, claim on boot, restored push", async () => {
    const dir = makeDir();
    const fake = makeFakeS3();
    const { dbPath, store } = makeSourceDb(dir);
    try {
      const lease = await initMirrorSeed(CFG, dbPath, "inst_mirror", 1000, fake.deps);
      expect(lease.head.gen).toBe(0);
      expect(lease.head.epoch).toBe(1);
      expect(fake.objects.has("mirror/head.json")).toBe(true);
      const beaten = await refreshMirrorHeartbeat(CFG, lease, 2000, fake.deps);
      expect(beaten.head.heartbeat_ts).toBe(2000);
      expect(beaten.etag === lease.etag).toBe(false);
      writeHeartbeat(store, 4242);
      const shipped = await shipWalChunks(CFG, dbPath, beaten, 3000, fake.deps);
      expect(shipped.head.wal_bytes).toBeGreaterThan(0);
      expect([...fake.objects.keys()].filter((k) => k.includes("/wal/")).length).toBe(1);
      const idle = await shipWalChunks(CFG, dbPath, shipped, 3500, fake.deps);
      expect(idle.head.wal_bytes).toBe(shipped.head.wal_bytes);
      store.close();
      const claimPath = join(dir, "claimed.db");
      const claimed = await claimMirrorOnBoot(CFG, claimPath, "inst_mirror", 4000, fake.deps);
      expect(claimed.head.epoch).toBe(2);
      expect(claimed.head.gen).toBe(1);
      expect(claimed.head.wal_bytes).toBe(0);
      const restored = await pushRestoredMirrorSnapshot(CFG, claimPath, "inst_mirror", 5000, fake.deps);
      expect(restored.head.gen).toBe(2);
      expect(restored.head.epoch).toBe(3);
    } finally {
      cleanup(dir);
    }
  });

  test("flush checkpoint advances gen; stale lease fenced and cleans base", async () => {
    const dir = makeDir();
    const fake = makeFakeS3();
    const { dbPath, store } = makeSourceDb(dir);
    try {
      const lease = await initMirrorSeed(CFG, dbPath, "inst_mirror", 1000, fake.deps);
      const flushed = await flushMirrorCheckpoint(CFG, dbPath, lease, 2000, fake.deps);
      expect(flushed.head.gen).toBe(1);
      expect(fake.objects.has("mirror/base/0000000001.sqlite.zst")).toBe(true);
      await expect(flushMirrorCheckpoint(CFG, dbPath, lease, 3000, fake.deps)).rejects.toThrow();
      expect(fake.objects.has("mirror/base/0000000002.sqlite.zst")).toBe(false);
      store.close();
    } finally {
      cleanup(dir);
    }
  });

  test("fencing and missing-object failures", async () => {
    const dir = makeDir();
    const fake = makeFakeS3();
    const { dbPath, store } = makeSourceDb(dir);
    try {
      await expect(claimMirrorOnBoot(CFG, join(dir, "x.db"), "inst_mirror", 1000, fake.deps)).rejects.toThrow("head.json not found");
      const lease: MirrorLease = await initMirrorSeed(CFG, dbPath, "inst_mirror", 1000, fake.deps);
      await expect(refreshMirrorHeartbeat(CFG, { head: lease.head, etag: "" }, 2000, fake.deps)).rejects.toThrow("missing etag");
      fake.objects.delete("mirror/base/0000000000.sqlite.zst");
      await expect(claimMirrorOnBoot(CFG, join(dir, "y.db"), "inst_mirror", 2000, fake.deps)).rejects.toThrow(
        "base object gen 0 not found",
      );
      store.close();
    } finally {
      cleanup(dir);
    }
  });

  test("divergent pre-existing base and vanished object are fenced", async () => {
    const dir = makeDir();
    const fake = makeFakeS3();
    const { dbPath, store } = makeSourceDb(dir);
    try {
      fake.objects.set("mirror/base/0000000000.sqlite.zst", {
        bytes: zstdCompressBytes(utf8Bytes("someone elses snapshot")),
        etag: '"divergent"',
      });
      await expect(initMirrorSeed(CFG, dbPath, "inst_mirror", 1000, fake.deps)).rejects.toThrow("divergent mirror object");
      fake.flags.vanishOn412 = true;
      await expect(initMirrorSeed(CFG, dbPath, "inst_mirror", 1000, fake.deps)).rejects.toThrow("vanished after 412");
      store.close();
    } finally {
      cleanup(dir);
    }
  });

  test("missing etag on PUT is an io error; restored push without head", async () => {
    const dir = makeDir();
    const fake = makeFakeS3();
    const { dbPath, store } = makeSourceDb(dir);
    try {
      fake.flags.omitEtag = true;
      await expect(initMirrorSeed(CFG, dbPath, "inst_mirror", 1000, fake.deps)).rejects.toThrow("missing etag");
      fake.flags.omitEtag = false;
      fake.objects.clear();
      const restored = await pushRestoredMirrorSnapshot(CFG, dbPath, "inst_mirror", 2000, fake.deps);
      expect(restored.head.gen).toBe(1);
      expect(restored.head.epoch).toBe(1);
      store.close();
    } finally {
      cleanup(dir);
    }
  });
});
