import { afterAll, describe, expect, test } from "bun:test";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { utf8Bytes } from "@capcli/protocol";
import { resolveBlobRefsAsync } from "../src/archive.wire.js";
import {
  assertPrivateKeyFileMode,
  assertSqliteFileShape,
  assertSqliteQuickCheck,
  classifyBearerAuth,
  collectWorktreeArchive,
  cpTree,
  currentCwd,
  currentPid,
  decodeHex,
  decodeTransportArchive,
  deriveEd25519PublicKeySync,
  detectStoreIsolation,
  dirOfPath,
  encodeTransportArchive,
  fdIsOpen,
  fileExists,
  generateEd25519KeyPairSync,
  hasSqliteMagic,
  isBunfsPath,
  isPathInsideDir,
  joinPosix,
  listDir,
  loadTlsEnv,
  loadTlsMaterial,
  mapSqliteError,
  materializeTlsOptions,
  normalizeEd25519PublicKeySync,
  openSqliteDatabase,
  prepareWorkerSpawn,
  readConfinedBytes,
  readEnvMap,
  readEnvVarStrict,
  readFdText,
  readFileBytes,
  readFileSize,
  readFreeDiskPct,
  readOptionalTextFile,
  readPayloadText,
  readPragma,
  readTextFile,
  readWorkspaceBlobSource,
  readWorktreeBlobBytes,
  registerShutdownHook,
  relativePosix,
  relativizeWorkspacePath,
  resolveCanonicalPath,
  resolveClientPayloadInput,
  resolveWorkspaceDir,
  signEd25519Sync,
  stderrIsTty,
  stdinIsTty,
  stdoutIsTty,
  stringWidth,
  verifyEd25519Sync,
  withSqliteRebuildLock,
  wrapFsErr,
  writeBinaryFile,
  writeConfinedClientFile,
  writeConfinedFile,
  writeFdText,
  writeStderrJsonLog,
  writeStderrText,
  writeStdoutText,
  writeTextFile,
  zstdCompressBytes,
  zstdDecompressBytesCapped,
} from "../src/index.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-rtcov-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const linkFile = (target: string, link: string): void => {
  try {
    symlinkSync(target, link);
  } catch (err) {
    if (process.platform !== "win32") throw err;
    symlinkSync(dirname(target), link, "junction");
  }
};

const errWithCode = (code: string, message = code): Error => Object.assign(new Error(message), { code });

describe("terminal/env/path/stream/compress", () => {
  test("terminal helpers", () => {
    expect(stringWidth("hello")).toBe(5);
    expect(typeof stdinIsTty()).toBe("boolean");
    expect(typeof stdoutIsTty()).toBe("boolean");
    expect(typeof stderrIsTty()).toBe("boolean");
    writeStdoutText("");
    writeStderrText("");
  });
  test("env map and strict var", () => {
    expect(readEnvMap()).toBe(process.env);
    process.env["CAPCLI_COV_EMPTY"] = "";
    try {
      expect(() => readEnvVarStrict("CAPCLI_COV_EMPTY", "set it")).toThrow("set but empty");
    } finally {
      Reflect.deleteProperty(process.env, "CAPCLI_COV_EMPTY");
    }
    expect(readEnvVarStrict("CAPCLI_COV_MISSING_XYZ", "set it")).toBeUndefined();
  });
  test("path helpers", () => {
    const dir = makeDir();
    expect(isBunfsPath("/$bunfs/root/x.js")).toBe(true);
    expect(isBunfsPath("B:\\~BUN\\root\\x.js")).toBe(true);
    expect(isBunfsPath("B:/~BUN/root/x.js")).toBe(true);
    expect(isBunfsPath("C:\\work\\x.js")).toBe(false);
    expect(dirOfPath("/a/b/c.txt")).toBe("/a/b");
    expect(dirOfPath("c.txt")).toBe("");
    expect(dirOfPath("a\\b\\c.txt")).toBe("a\\b");
    expect(joinPosix("a/b", "../c/./d")).toBe("a/c/d");
    expect(joinPosix("", "x")).toBe("x");
    expect(relativePosix("/a/b", "/a/b/c.txt")).toBe("./c.txt");
    expect(relativePosix("/a/b", "/a/b")).toBe("");
    expect(relativePosix("/a/b", "/a/other.txt")).toBe("../other.txt");
    expect(isPathInsideDir(join(dir, "nope.txt"), dir)).toBe(false);
    writeFileSync(join(dir, "inside.txt"), "x");
    expect(isPathInsideDir(join(dir, "inside.txt"), dir)).toBe(true);
    expect(isPathInsideDir(dir, dir)).toBe(false);
    expect(relativizeWorkspacePath(dir, join(dir, "inside.txt"), { realpathBase: true })).toBe("inside.txt");
    const outsideAbs = join(makeDir(), "passwd");
    expect(relativizeWorkspacePath(join(dir, "missing"), outsideAbs, { realpathBase: true })).toBe(outsideAbs);
    expect(relativizeWorkspacePath(dir, outsideAbs, { realpathBase: true })).toBe(outsideAbs);
    const linkDir = join(makeDir(), "ws-link");
    symlinkSync(dir, linkDir, "junction");
    expect(relativizeWorkspacePath(linkDir, join(linkDir, "inside.txt"), { realpathBase: true })).toBe("inside.txt");
    expect(relativizeWorkspacePath(linkDir, join(dir, "inside.txt"), { realpathBase: true })).toBe("inside.txt");
    expect(relativizeWorkspacePath(dir, join(linkDir, "inside.txt"), { realpathBase: true })).toBe("inside.txt");
    expect(relativizeWorkspacePath(linkDir, join(linkDir, "new-output.txt"), { realpathBase: true })).toBe("new-output.txt");
    expect(relativizeWorkspacePath(dir, "relative.txt")).toBe("relative.txt");
    const ws = makeDir();
    mkdirSync(join(ws, "sub", "deep"), { recursive: true });
    writeFileSync(join(ws, ".capcli-root"), "{}");
    expect(resolveWorkspaceDir(join(ws, "sub", "deep"))).toBe(ws);
    const bare = makeDir();
    expect(resolveWorkspaceDir(bare)).toBe(bare);
  });
  test("fd helpers", () => {
    const dir = makeDir();
    const file = join(dir, "fd.txt");
    const fd = openSync(file, "w+");
    try {
      writeFdText(fd, "hello fd");
      expect(fdIsOpen(fd)).toBe(true);
    } finally {
      closeSync(fd);
    }
    expect(fdIsOpen(9999)).toBe(false);
    const readFd = openSync(file, "r");
    try {
      expect(readFdText(readFd)).toBe("hello fd");
    } finally {
      closeSync(readFd);
    }
  });
  test("zstd capped overflow", () => {
    const compressed = zstdCompressBytes(utf8Bytes("x".repeat(1000)));
    expect(zstdDecompressBytesCapped(compressed, 2000).byteLength).toBe(1000);
    expect(() => zstdDecompressBytesCapped(compressed, 10)).toThrow("decompressed bytes exceed 10");
  });
});

describe("archive and blob source", () => {
  const seedWorktree = (): string => {
    const dir = makeDir();
    mkdirSync(join(dir, "cells"), { recursive: true });
    writeFileSync(join(dir, "registry.json"), "{}");
    writeFileSync(join(dir, "cells", "orders.js"), "export {};");
    writeFileSync(join(dir, "payload.json"), JSON.stringify({ note: "@blob:img.bin", n: 1 }));
    writeFileSync(join(dir, "img.bin"), "PNGDATA");
    mkdirSync(join(dir, ".capcli"), { recursive: true });
    writeFileSync(join(dir, ".capcli", "secret.txt"), "shh");
    return dir;
  };
  test("collect/encode/decode archive round trip and corruption", () => {
    const dir = seedWorktree();
    const archive = collectWorktreeArchive(dir);
    expect(archive.entries.map((e) => e.path)).toContain("registry.json");
    const encoded = encodeTransportArchive(archive);
    const decoded = decodeTransportArchive(encoded);
    expect(decoded?.entries.length).toBe(archive.entries.length);
    expect(decodeTransportArchive(undefined)).toBeUndefined();
    expect(() => decodeTransportArchive(null)).toThrow("must not be null");
    expect(() => decodeTransportArchive("nope")).toThrow("invalid transport archive");
    expect(() => decodeTransportArchive({ entries: "nope" })).toThrow("invalid transport archive");
    expect(() => decodeTransportArchive({ slice_cell: 5, entries: [] })).toThrow("slice_cell");
    expect(() => decodeTransportArchive({ entries: [{ path: "", b64: "" }] })).toThrow("corrupt transport archive entry");
    expect(() => decodeTransportArchive({ entries: [{ path: "a.txt" }] })).toThrow("corrupt transport archive entry");
    const sliced = decodeTransportArchive({ slice_cell: "orders", entries: [] });
    expect(sliced?.slice).toBe("orders");
    expect(encodeTransportArchive(sliced ?? { entries: [] })).toEqual({ slice_cell: "orders", entries: [] });
  });
  test("resolveBlobRefsAsync and client payload input", async () => {
    const resolved = await resolveBlobRefsAsync({ a: "@blob:x.png", b: ["@blob:y.png", 2], c: "plain" }, async (p) => `sha-${p}`);
    expect(resolved).toEqual({ a: "blob://sha-x.png", b: ["blob://sha-y.png", 2], c: "plain" });
    expect(await resolveBlobRefsAsync(42, async () => "x")).toBe(42);
    const dir = seedWorktree();
    expect(resolveClientPayloadInput('{"a":1}', dir)).toEqual({ a: 1 });
    expect(resolveClientPayloadInput("@payload.json", dir)).toEqual({ note: "@blob:img.bin", n: 1 });
    const uploaded = resolveClientPayloadInput("@payload.json", dir, (bytes) => `up-${bytes.byteLength}`);
    expect(uploaded).toEqual({ note: "blob://up-7", n: 1 });
  });
  test("blob source guards", () => {
    const dir = seedWorktree();
    expect(readPayloadText("payload.json", dir)).toContain("@blob:");
    expect(() => readPayloadText("missing.json", dir)).toThrow();
    expect(new TextDecoder().decode(readWorktreeBlobBytes("img.bin", dir))).toBe("PNGDATA");
    expect(() => readWorktreeBlobBytes(".capcli/secret.txt", dir)).toThrow("under .capcli");
    expect(() => readWorktreeBlobBytes("../outside.txt", dir)).toThrow();
    const outside = makeDir();
    writeFileSync(join(outside, "evil.txt"), "evil");
    linkFile(join(outside, "evil.txt"), join(dir, "link.txt"));
    expect(() => readWorktreeBlobBytes("link.txt", dir)).toThrow();
    expect(new TextDecoder().decode(readWorkspaceBlobSource(dir, join(dir, "img.bin")))).toBe("PNGDATA");
    const blobLink = join(makeDir(), "blob-ws-link");
    symlinkSync(dir, blobLink, "junction");
    expect(new TextDecoder().decode(readWorkspaceBlobSource(blobLink, join(blobLink, "img.bin")))).toBe("PNGDATA");
    expect(new TextDecoder().decode(readWorkspaceBlobSource(blobLink, join(dir, "img.bin")))).toBe("PNGDATA");
    expect(new TextDecoder().decode(readWorkspaceBlobSource(dir, "img.bin"))).toBe("PNGDATA");
    expect(() => readWorkspaceBlobSource(dir, join(makeDir(), "passwd"))).toThrow("inside the workspace");
    expect(() => readWorkspaceBlobSource(dir, "../outside.txt")).toThrow("inside the workspace");
  });
});

describe("fs adapter errors and helpers", () => {
  test("wrapFsErr classification", () => {
    expect(wrapFsErr(errWithCode("ENOSPC"), "/x").message).toContain("no space");
    expect(wrapFsErr(errWithCode("ELOOP"), "/x").message).toContain("symlink forbidden");
    expect(wrapFsErr(errWithCode("ENOENT"), "/x").message).toContain("file not found");
    expect(wrapFsErr(errWithCode("ENOTDIR"), "/x", { missingCode: "E_NEEDS_INPUT", missingMessage: "custom missing" }).message).toBe(
      "custom missing",
    );
    expect(wrapFsErr(errWithCode("ENOENT"), "/x", { missingCode: "E_NEEDS_INPUT" }).message).toContain("file not found: /x");
    expect(wrapFsErr(errWithCode("EISDIR"), "/x").message).toContain("not a file");
    expect(wrapFsErr(errWithCode("EACCES", "denied"), "/x").message).toContain("fs error on /x: denied");
    expect(wrapFsErr(errWithCode("EACCES"), "/x", { missingCode: "E_NEEDS_INPUT" }).message).toContain("(EACCES)");
    expect(wrapFsErr(null, "/x").message).toContain("fs error on /x");
    const domain = wrapFsErr(errWithCode("ENOENT"), "/x");
    expect(wrapFsErr(domain, "/y")).toBe(domain);
  });
  test("read/write helpers", () => {
    const dir = makeDir();
    const file = join(dir, "a.txt");
    writeTextFile(file, "hello");
    expect(readTextFile(file)).toBe("hello");
    writeBinaryFile(join(dir, "b.bin"), utf8Bytes("bin"));
    expect(readFileSync(join(dir, "b.bin"), "utf8")).toBe("bin");
    expect([...listDir(dir)].sort()).toEqual(["a.txt", "b.bin"]);
    expect(listDir(join(dir, "missing"))).toEqual([]);
    const copyDest = join(makeDir(), "copy");
    cpTree(dir, copyDest);
    expect(existsSync(join(copyDest, "a.txt"))).toBe(true);
    expect(readFileSize(file)).toBe(5);
    expect(readFileSize(join(dir, "missing.txt"))).toBe(0);
    expect(readOptionalTextFile(join(dir, "missing.txt"))).toBeNull();
    expect(fileExists(file)).toBe(true);
    expect(fileExists(join(dir, "missing.txt"))).toBe(false);
    expect(fileExists(dir)).toBe(true);
    expect(resolveCanonicalPath(join(dir, "missing.txt"))).toBe(join(dir, "missing.txt"));
    expect(readFreeDiskPct(join(dir, "missing", "deep"))).toBeGreaterThanOrEqual(0);
    expect(readFileBytes(file).byteLength).toBe(5);
    expect(() => readFileBytes(join(dir, "missing.txt"))).toThrow("file not found");
    expect(() => readFileBytes(dir)).toThrow();
  });
  test("confined read/write guards", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "big.bin"), "x".repeat(100));
    expect(() => readConfinedBytes(dir, "big.bin", 10)).toThrow("exceeds 10 bytes");
    expect(() => readConfinedBytes(dir, ".", 100)).toThrow();
    mkdirSync(join(dir, "subdir"));
    expect(() => readConfinedBytes(dir, "subdir", 100)).toThrow("not a regular file");
    const outside = makeDir();
    writeFileSync(join(outside, "evil.txt"), "evil");
    linkFile(join(outside, "evil.txt"), join(dir, "link.txt"));
    expect(() => readConfinedBytes(dir, "link.txt", 100)).toThrow();
    writeConfinedFile(dir, "nested/out.txt", utf8Bytes("confined"));
    expect(readFileSync(join(dir, "nested", "out.txt"), "utf8")).toBe("confined");
    symlinkSync(outside, join(dir, "linkdir"), "junction");
    expect(() => writeConfinedFile(dir, "linkdir/evil.txt", utf8Bytes("x"))).toThrow();
    writeConfinedClientFile("client-out.txt", utf8Bytes("client"), dir);
    expect(readFileSync(join(dir, "client-out.txt"), "utf8")).toBe("client");
    expect(() => writeConfinedClientFile("../escape.txt", utf8Bytes("x"), dir)).toThrow();
    expect(() => writeConfinedClientFile("linkdir/evil.txt", utf8Bytes("x"), dir)).toThrow("escapes workspace via symlink");
  });
  test("private key mode guard", () => {
    const dir = makeDir();
    const key = join(dir, "key.pem");
    writeFileSync(key, "key", { mode: 0o600 });
    expect(() => assertPrivateKeyFileMode(key, "tls key")).not.toThrow();
    linkFile(key, join(dir, "link.pem"));
    expect(() => assertPrivateKeyFileMode(join(dir, "link.pem"), "tls key")).toThrow("regular file owned");
    expect(() => assertPrivateKeyFileMode(dir, "tls key")).toThrow("regular file owned");
  });
});

describe("crypto bearer/hex/ed25519", () => {
  test("classifyBearerAuth mismatch and ok", () => {
    expect(classifyBearerAuth({ authorization: "Bearer tok1" }, { requireBearer: true, expectedToken: "tok2" })).toEqual({
      kind: "mismatch",
    });
    expect(classifyBearerAuth({ authorization: "Bearer tok1" }, { requireBearer: true, expectedToken: "tok1" })).toEqual({
      kind: "ok",
      token: "tok1",
    });
    expect(classifyBearerAuth({}, { requireBearer: false })).toEqual({ kind: "ok", token: null });
  });
  test("decodeHex", () => {
    expect([...decodeHex("00ff10")]).toEqual([0, 255, 16]);
    expect(decodeHex("abc").byteLength).toBe(0);
    expect(decodeHex("zz").byteLength).toBe(0);
    expect(decodeHex("").byteLength).toBe(0);
  });
  test("ed25519 pem public key, malformed, bad signature", () => {
    const pair = generateEd25519KeyPairSync();
    const sig = signEd25519Sync(pair.privateKeyPem, "payload");
    expect(verifyEd25519Sync(pair.publicKeyBase64, "payload", sig)).toBe(true);
    const derived = deriveEd25519PublicKeySync(pair.privateKeyPem);
    expect(verifyEd25519Sync(derived.publicKeyPem, "payload", sig)).toBe(true);
    expect(normalizeEd25519PublicKeySync(derived.publicKeyPem)).toBe(pair.publicKeyBase64);
    expect(() => normalizeEd25519PublicKeySync("not-a-key!!!")).toThrow("malformed");
    expect(() => normalizeEd25519PublicKeySync("aGVsbG8=")).toThrow("malformed");
    expect(verifyEd25519Sync(pair.publicKeyBase64, "payload", "!!!not-base64!!!")).toBe(false);
    expect(() => verifyEd25519Sync("garbage", "payload", sig)).toThrow("malformed");
  });
});

describe("process helpers", () => {
  test("pid/cwd/uid/shutdown hook/stderr log", async () => {
    expect(currentPid()).toBe(process.pid);
    expect(currentCwd()).toBe(process.cwd());
    let fired = 0;
    const off = registerShutdownHook(async () => {
      fired += 1;
    });
    process.emit("SIGINT");
    process.emit("SIGTERM");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    expect(fired).toBe(1);
    off();
    const offFail = registerShutdownHook(async () => {
      throw new Error("shutdown boom");
    });
    process.emit("SIGINT");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    offFail();
    writeStderrJsonLog("cov_event", { ok: true, n: 1 });
  });
});

describe("sqlite adapter", () => {
  test("mapSqliteError classification", () => {
    expect(mapSqliteError(new Error("SQLITE_CORRUPT: malformed"), "/db").message).toContain("corrupt database");
    expect(mapSqliteError(new Error("no such table: x"), "/db").message).toContain("schema drift");
    expect(mapSqliteError(new Error("SQLITE_CANTOPEN: unable to open database"), "/db").message).toContain("cannot open");
    const other = new Error("something else");
    expect(mapSqliteError(other, "/db")).toBe(other);
  });
  test("magic, shape, pragma, quick check, rebuild lock", () => {
    const dir = makeDir();
    const dbPath = join(dir, "test.db");
    expect(hasSqliteMagic(dbPath)).toBe(true);
    expect(() => assertSqliteFileShape(dbPath, { mustExist: true })).toThrow("no database");
    writeFileSync(dbPath, "");
    expect(hasSqliteMagic(dbPath)).toBe(true);
    expect(() => assertSqliteFileShape(dbPath, { mustExist: true })).toThrow("no database");
    assertSqliteFileShape(dbPath);
    rmSync(dbPath);
    const db = openSqliteDatabase(dbPath, { create: true });
    try {
      db.session.exec("CREATE TABLE t (id INTEGER)");
      expect(readPragma(db.session, "journal_mode")).not.toBeNull();
      expect(() => readPragma(db.session, "bad;pragma")).toThrow("invalid pragma");
      assertSqliteQuickCheck(dbPath, db.session);
      expect(() =>
        assertSqliteQuickCheck(dbPath, {
          ...db.session,
          all: <T>(): readonly T[] => JSON.parse('[{"quick_check":"corrupt"}]'),
        }),
      ).toThrow("quick_check");
    } finally {
      db.close();
    }
    expect(withSqliteRebuildLock(dbPath, () => 42)).toBe(42);
    expect(existsSync(`${dbPath}.rebuild.lock`)).toBe(true);
    const lockPath = `${dbPath}.rebuild.lock`;
    writeFileSync(lockPath, "");
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(lockPath, old, old);
    expect(withSqliteRebuildLock(dbPath, () => "reclaimed")).toBe("reclaimed");
  });
});

describe("tls material", () => {
  test("load/materialize/env values", () => {
    const dir = makeDir();
    const certPath = join(dir, "cert.pem");
    writeFileSync(certPath, "-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----");
    const keyPath = join(dir, "key.pem");
    writeFileSync(keyPath, "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----");
    expect(loadTlsMaterial("-----BEGIN CERTIFICATE-----inline")).toContain("inline");
    expect(loadTlsMaterial(certPath)).toContain("CERTIFICATE");
    expect(loadTlsMaterial(certPath, { label: "cert", noFollow: true })).toContain("CERTIFICATE");
    linkFile(certPath, join(dir, "link.pem"));
    expect(() => loadTlsMaterial(join(dir, "link.pem"), { label: "cert", noFollow: true })).toThrow("unreadable");
    expect(() => loadTlsMaterial(join(dir, "missing.pem"), { label: "cert", errorDetail: true })).toThrow("unreadable:");
    expect(() => loadTlsMaterial(dir, { label: "cert" })).toThrow("unreadable");
    const emptyPath = join(dir, "empty.pem");
    writeFileSync(emptyPath, "");
    expect(() => loadTlsMaterial(emptyPath, { label: "cert", rejectEmpty: true })).toThrow("unreadable");
    const materialized = materializeTlsOptions(
      { cert: certPath, key: keyPath, ca: certPath },
      { labels: { cert: "cert", key: "key", ca: "ca" }, noFollow: true, requestCertWhenCa: true },
    );
    expect(materialized.cert).toContain("CERTIFICATE");
    expect(materialized.request_cert).toBe(true);
    const bare = materializeTlsOptions({ cert: "-----BEGIN CERTIFICATE-----x", key: "-----BEGIN PRIVATE KEY-----y" });
    expect(bare.ca).toBeUndefined();
    const names = { cert: "CERT", key: "KEY", ca: "CA" };
    expect(loadTlsEnv({}, names, { pairMessage: "pair", allowCaOnly: false })).toBeUndefined();
    expect(loadTlsEnv({ CA: "ca.pem" }, names, { pairMessage: "pair", allowCaOnly: true })).toEqual({ ca: "ca.pem" });
    expect(loadTlsEnv({ CA: "ca.pem" }, names, { pairMessage: "pair", allowCaOnly: false })).toBeUndefined();
    expect(loadTlsEnv({ CERT: "c", KEY: "k", CA: "ca" }, names, { pairMessage: "pair", allowCaOnly: false })).toEqual({
      cert: "c",
      key: "k",
      ca: "ca",
    });
    expect(() => loadTlsEnv({ CERT: "c" }, names, { pairMessage: "cert/key pair required", allowCaOnly: false })).toThrow("pair required");
  });
});

describe("sandbox detect and worker spawn", () => {
  test("detectStoreIsolation env override and default", () => {
    const dir = makeDir();
    const dbPath = join(dir, "x.db");
    writeFileSync(dbPath, "x");
    const prior = process.env["CAPCLI_CONFINED"];
    process.env["CAPCLI_CONFINED"] = "1";
    try {
      expect(detectStoreIsolation(dbPath)).toBe("host-confined");
    } finally {
      Reflect.deleteProperty(process.env, "CAPCLI_CONFINED");
    }
    try {
      if (process.platform === "linux") {
        expect(["host-confined", "cooperative"]).toContain(detectStoreIsolation(dbPath));
        expect(["host-confined", "cooperative"]).toContain(detectStoreIsolation(join(dir, "missing.db")));
      } else {
        expect(detectStoreIsolation(dbPath)).toBe("cooperative");
        expect(detectStoreIsolation(join(dir, "missing.db"))).toBe("cooperative");
      }
    } finally {
      if (prior !== undefined) process.env["CAPCLI_CONFINED"] = prior;
    }
  });
  test("prepareWorkerSpawn cooperative plan and cleanup", async () => {
    const dir = makeDir();
    const worker = join(dir, "worker.js");
    writeFileSync(worker, "console.log('hi')");
    const plan = await prepareWorkerSpawn(worker, "turn", 5000, "cooperative");
    expect(plan.sandboxed).toBe(false);
    expect(plan.cmd.join(" ")).toContain("worker.js");
    expect(existsSync(plan.cwd)).toBe(true);
    plan.cleanup();
    expect(existsSync(plan.cwd)).toBe(false);
    const upcast = await prepareWorkerSpawn(worker, "upcast", 5000, "cooperative");
    expect(upcast.cmd.join(" ")).toContain("--upcast");
    upcast.cleanup();
  });
});
