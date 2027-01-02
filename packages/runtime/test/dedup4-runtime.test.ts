import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { utf8Bytes } from "@capcli/protocol";
import {
  acquireExclusiveFileLock,
  bunExecutableOrThrow,
  collectCappedBytes,
  formatJsonHttpResponse,
  formatTypedHttpError,
  loadTlsMaterial,
  probeUnixSocket,
  readFileBytes,
  renameWithRetry,
  resolveAnchoredAssetsDir,
  sha256Bytes,
  sleepMs,
  spawnProcess,
  writeAtomicBytes,
  writePrivateKeyFileAtomic,
  writeTextFile,
} from "../src/index.js";
import { sleepSyncCore } from "../src/process.adapter.js";

const IS_WIN32 = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "capcli-runtime-dedup4-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const codeOf = (err: unknown): unknown => {
  if (typeof err !== "object" || err === null) return undefined;
  const diagnostic: unknown = Reflect.get(err, "diagnostic");
  if (typeof diagnostic !== "object" || diagnostic === null) return undefined;
  return Reflect.get(diagnostic, "code");
};

const thrown = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected function to throw");
};

describe("acquireExclusiveFileLock", () => {
  test("held second acquire fails typed, release allows re-acquire, release is idempotent", () => {
    const lockPath = join(root, "lock-basic", "private", "capcli.lock");
    const first = acquireExclusiveFileLock(lockPath);
    expect(existsSync(lockPath)).toBe(true);
    const err = thrown(() => acquireExclusiveFileLock(lockPath));
    expect(codeOf(err)).toBe("E_TXN_TIMEOUT");
    expect(err instanceof Error ? err.message : "").toContain("already held");
    first.release();
    first.release();
    const second = acquireExclusiveFileLock(lockPath);
    second.release();
  });

  test("unsupported platform fails typed instead of running unlocked", () => {
    const err = thrown(() => acquireExclusiveFileLock(join(root, "lock-freebsd", "capcli.lock"), { platform: "freebsd" }));
    expect(codeOf(err)).toBe("E_SANDBOX_UNAVAILABLE");
    expect(err instanceof Error ? err.message : "").toContain("refusing to run unlocked");
  });

  test("foreign platform injection fails typed when its FFI library is absent", () => {
    if (IS_WIN32) return;
    const err = thrown(() => acquireExclusiveFileLock(join(root, "lock-win32", "capcli.lock"), { platform: "win32" }));
    expect(codeOf(err)).toBe("E_SANDBOX_UNAVAILABLE");
  });

  test("SIGKILLed holder auto-releases via kernel", async () => {
    if (IS_WIN32) return;
    const dir = join(root, "lock-sigkill");
    mkdirSync(dir, { recursive: true });
    const lockPath = join(dir, "capcli.lock");
    const readyPath = join(dir, "ready");
    const scriptPath = join(dir, "holder.ts");
    const lockModule = pathToFileURL(join(import.meta.dir, "..", "src", "lock.adapter.ts")).href;
    writeFileSync(
      scriptPath,
      [
        `import { writeFileSync } from "node:fs";`,
        `import { acquireExclusiveFileLock } from ${JSON.stringify(lockModule)};`,
        "acquireExclusiveFileLock(process.argv[2]);",
        `writeFileSync(process.argv[3], "ready");`,
        "setInterval(() => undefined, 1000);",
      ].join("\n"),
    );
    const child = spawnProcess({ cmd: [bunExecutableOrThrow(), scriptPath, lockPath, readyPath] });
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(readyPath)) {
        if (Date.now() > deadline) throw new Error("lock holder child never became ready");
        await sleepMs(10);
      }
      expect(codeOf(thrown(() => acquireExclusiveFileLock(lockPath)))).toBe("E_TXN_TIMEOUT");
      child.kill(9);
      await child.exited;
      const after = acquireExclusiveFileLock(lockPath);
      after.release();
    } finally {
      child.kill(9);
      await child.exited;
    }
  });
});

describe("collectCappedBytes", () => {
  const readerOf = (chunks: readonly Uint8Array[], state: { cancelled: boolean }) => {
    let index = 0;
    return {
      read: (): Promise<{ done: boolean; value?: Uint8Array }> => {
        const value = chunks[index];
        index += 1;
        return Promise.resolve(value === undefined ? { done: true } : { done: false, value });
      },
      cancel: (): Promise<unknown> => {
        state.cancelled = true;
        return Promise.resolve(undefined);
      },
    };
  };

  test("collects under cap and cancels reader in finally", async () => {
    const state = { cancelled: false };
    const out = await collectCappedBytes(readerOf([utf8Bytes("ab"), utf8Bytes("cd")], state), 4, "too big");
    expect(new TextDecoder().decode(out)).toBe("abcd");
    expect(state.cancelled).toBe(true);
  });

  test("NaN and negative caps reject before reading", async () => {
    const state = { cancelled: false };
    await expect(collectCappedBytes(readerOf([utf8Bytes("ab")], state), Number.NaN, "too big")).rejects.toThrow(
      "stream byte cap must be a non-negative integer",
    );
    await expect(collectCappedBytes(readerOf([utf8Bytes("ab")], state), -1, "too big")).rejects.toThrow(
      "stream byte cap must be a non-negative integer",
    );
    await expect(collectCappedBytes(readerOf([utf8Bytes("ab")], state), 1.5, "too big")).rejects.toThrow(
      "stream byte cap must be a non-negative integer",
    );
  });

  test("overflow throws typed with measured/ceiling, fires onOverflow, cancels", async () => {
    const state = { cancelled: false };
    let overflowed = false;
    let err: unknown;
    try {
      await collectCappedBytes(readerOf([utf8Bytes("abc"), utf8Bytes("de")], state), 4, "body too big", () => {
        overflowed = true;
      });
    } catch (caught) {
      err = caught;
    }
    expect(codeOf(err)).toBe("E_EGRESS_OVERFLOW");
    expect(err instanceof Error ? err.message : "").toContain("body too big");
    const diagnostic: unknown = typeof err === "object" && err !== null ? Reflect.get(err, "diagnostic") : undefined;
    expect(typeof diagnostic === "object" && diagnostic !== null ? Reflect.get(diagnostic, "measured") : undefined).toBe(5);
    expect(typeof diagnostic === "object" && diagnostic !== null ? Reflect.get(diagnostic, "ceiling") : undefined).toBe(4);
    expect(overflowed).toBe(true);
    expect(state.cancelled).toBe(true);
  });
});

describe("readFileBytes options", () => {
  test("maxBytes caps with typed overflow", () => {
    const file = join(root, "capped.bin");
    writeFileSync(file, "12345");
    expect(readFileBytes(file, { maxBytes: 5 }).byteLength).toBe(5);
    expect(codeOf(thrown(() => readFileBytes(file, { maxBytes: 4 })))).toBe("E_EGRESS_OVERFLOW");
    expect(codeOf(thrown(() => readFileBytes(file, { maxBytes: Number.NaN })))).toBe("E_CONTRACT_VIOLATION");
    expect(codeOf(thrown(() => readFileBytes(file, { maxBytes: -1 })))).toBe("E_CONTRACT_VIOLATION");
  });

  test("noFollow defaults on, explicit false follows symlink", () => {
    if (IS_WIN32) return;
    const target = join(root, "real.txt");
    const link = join(root, "link.txt");
    writeFileSync(target, "real");
    symlinkSync(target, link);
    expect(() => readFileBytes(link)).toThrow("symlink forbidden");
    expect(() => readFileBytes(link, { noFollow: true })).toThrow("symlink forbidden");
    expect(new TextDecoder().decode(readFileBytes(link, { noFollow: false }))).toBe("real");
  });

  test("directory and missing file fail typed", () => {
    expect(() => readFileBytes(root)).toThrow("not a regular file");
    expect(() => readFileBytes(join(root, "missing.bin"))).toThrow("file not found");
  });
});

describe("http formatters", () => {
  test("formatTypedHttpError without and with code, 401 challenge", () => {
    expect(formatTypedHttpError(400, "bad")).toEqual({
      status: 400,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ error: "bad" }),
    });
    const unauth = formatTypedHttpError(401, "nope", "E_PERMIT_INVALID");
    expect(unauth.headers?.["www-authenticate"]).toBe("Bearer");
    expect(unauth.body).toBe(JSON.stringify({ error: "nope", code: "E_PERMIT_INVALID" }));
  });

  test("formatJsonHttpResponse defaults 200 and honors status", () => {
    expect(formatJsonHttpResponse("{}")).toEqual({ status: 200, headers: { "content-type": "application/json" }, body: "{}" });
    expect(formatJsonHttpResponse("{}", 503).status).toBe(503);
  });
});

describe("writePrivateKeyFileAtomic", () => {
  test("writes 0600 atomically, creates 0700 parent, tightens existing file", () => {
    const keyPath = join(root, "keys", "private", "bundle-signing.key");
    writePrivateKeyFileAtomic(keyPath, "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n");
    expect(readFileSync(keyPath, "utf8")).toContain("BEGIN PRIVATE KEY");
    if (!IS_WIN32) {
      expect(statSync(keyPath).mode & 0o777).toBe(0o600);
      expect(statSync(join(root, "keys", "private")).mode & 0o777).toBe(0o700);
    }
    const loose = join(root, "loose.key");
    writeFileSync(loose, "old", { mode: 0o644 });
    writePrivateKeyFileAtomic(loose, "new-pem");
    expect(readFileSync(loose, "utf8")).toBe("new-pem");
    if (!IS_WIN32) expect(statSync(loose).mode & 0o777).toBe(0o600);
  });
});

describe("resolveAnchoredAssetsDir", () => {
  const makeAssets = (dir: string): string => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.txt"), "alpha");
    const manifestText = JSON.stringify({ version: "1.0.0", files: { "a.txt": sha256Bytes(utf8Bytes("alpha")) } });
    writeFileSync(join(dir, "manifest.json"), manifestText);
    return sha256Bytes(utf8Bytes(manifestText));
  };

  test("package candidate resolves and verifies", () => {
    const pkgDir = join(root, "pkg");
    const assetsDir = join(pkgDir, "assets");
    const sha = makeAssets(assetsDir);
    const module_url = pathToFileURL(join(pkgDir, "dist", "index.js")).href;
    const found = resolveAnchoredAssetsDir({
      module_url,
      package_assets_rel_path: "../assets",
      exe_assets_rel_path: "assets/pkg",
      expected_manifest_sha256: sha,
      expected_version: "1.0.0",
      label: "pkg",
      exec_path: join(root, "no-exe", "capcli"),
    });
    expect(found).toBe(assetsDir);
  });

  test("bunfs module falls back to exe candidate", () => {
    const exeDir = join(root, "exe-home");
    const assetsDir = join(exeDir, "assets", "surface");
    const sha = makeAssets(assetsDir);
    const found = resolveAnchoredAssetsDir({
      module_url: "file:///$bunfs/root/index.js",
      package_assets_rel_path: "../assets",
      exe_assets_rel_path: "assets/surface",
      expected_manifest_sha256: sha,
      label: "surface",
      exec_path: join(exeDir, "capcli"),
    });
    expect(found).toBe(assetsDir);
  });

  test("missing assets and manifest drift fail typed", () => {
    const missing = thrown(() =>
      resolveAnchoredAssetsDir({
        module_url: pathToFileURL(join(root, "nowhere", "dist", "index.js")).href,
        package_assets_rel_path: "../assets",
        exe_assets_rel_path: "assets/pkg",
        expected_manifest_sha256: "0".repeat(64),
        label: "pkg",
        exec_path: join(root, "no-exe", "capcli"),
      }),
    );
    expect(codeOf(missing)).toBe("E_IO_UPSTREAM");
    expect(missing instanceof Error ? missing.message : "").toContain("searched");

    const pkgDir = join(root, "pkg-drift");
    makeAssets(join(pkgDir, "assets"));
    const drift = thrown(() =>
      resolveAnchoredAssetsDir({
        module_url: pathToFileURL(join(pkgDir, "dist", "index.js")).href,
        package_assets_rel_path: "../assets",
        exe_assets_rel_path: "assets/pkg",
        expected_manifest_sha256: "0".repeat(64),
        label: "pkg",
        exec_path: join(root, "no-exe", "capcli"),
      }),
    );
    expect(codeOf(drift)).toBe("E_SCHEMA_DRIFT");
  });

  test("required_files skips incomplete package candidate", () => {
    const pkgDir = join(root, "pkg-incomplete");
    const sha = makeAssets(join(pkgDir, "assets"));
    const exeDir = join(root, "exe-incomplete");
    const exeAssets = join(exeDir, "assets", "ts-lib");
    mkdirSync(exeAssets, { recursive: true });
    writeFileSync(join(exeAssets, "lib.d.ts"), "declare const x: number;");
    const manifestText = JSON.stringify({
      version: "1.0.0",
      files: { "lib.d.ts": sha256Bytes(utf8Bytes("declare const x: number;")) },
    });
    writeFileSync(join(exeAssets, "manifest.json"), manifestText);
    const exeSha = sha256Bytes(utf8Bytes(manifestText));
    expect(sha).not.toBe(exeSha);
    const found = resolveAnchoredAssetsDir({
      module_url: pathToFileURL(join(pkgDir, "dist", "index.js")).href,
      package_assets_rel_path: "../assets",
      exe_assets_rel_path: "assets/ts-lib",
      expected_manifest_sha256: exeSha,
      label: "ts-lib",
      required_files: ["lib.d.ts"],
      exec_path: join(exeDir, "capcli"),
    });
    expect(found).toBe(exeAssets);
  });
});

describe("tls material via fs", () => {
  test("labeled noFollow rejects symlink, follow reads it", () => {
    if (IS_WIN32) return;
    const target = join(root, "cert.pem");
    const link = join(root, "cert-link.pem");
    writeFileSync(target, "cert-body");
    symlinkSync(target, link);
    expect(() => loadTlsMaterial(link, { label: "CAPCLI_TLS_CERT", noFollow: true })).toThrow("unreadable");
    expect(loadTlsMaterial(link, { label: "CAPCLI_TLS_CERT", noFollow: false })).toBe("cert-body");
    expect(loadTlsMaterial(target)).toBe("cert-body");
  });
});

describe("sleepSyncCore", () => {
  test("blocks briefly and returns", () => {
    const start = Date.now();
    sleepSyncCore(5);
    expect(Date.now() - start).toBeGreaterThanOrEqual(4);
  });
});

describe("composed runtime surface", () => {
  test("renameWithRetry, writeAtomicBytes, writeTextFile, probeUnixSocket missing", async () => {
    const src = join(root, "compose-src.txt");
    const dst = join(root, "compose-dst.txt");
    writeTextFile(src, "hello");
    renameWithRetry(src, dst);
    expect(readFileSync(dst, "utf8")).toBe("hello");
    writeAtomicBytes(dst, utf8Bytes("world"), { mode: 0o600 });
    expect(readFileSync(dst, "utf8")).toBe("world");
    expect(await probeUnixSocket(join(root, "missing.sock"))).toBe(false);
  });
});
