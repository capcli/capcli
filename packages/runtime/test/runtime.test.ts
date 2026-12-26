import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aes256GcmDecrypt,
  aes256GcmEncrypt,
  assertPrivateKeyFileMode,
  connectSocket,
  currentExecPath,
  decodeBase64,
  encodeBase64,
  hmacSha256Bytes,
  hmacSha256Hex,
  isPathInsideDir,
  listenSocket,
  readConfinedBytes,
  sha256Hex,
  spawnSyncProcess,
  timingSafeEqBytes,
  timingSafeTokenEq,
  walkDir,
  writeAtomicBytes,
  writeConfinedClientFile,
  writeNewFile,
  zstdCompressBytes,
  zstdDecompressBytesCapped,
} from "../src/index.js";

const IS_WIN32 = process.platform === "win32";

const root = mkdtempSync(join(tmpdir(), "capcli-runtime-test-"));
// maxRetries covers transient Windows EBUSY (open handles, AV scans).
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const modeOf = (path: string): number => statSync(path).mode & 0o777;

/** POSIX modes are not enforced on Windows (NTFS ACLs govern); assert there only. */
const expectMode = (path: string, mode: number): void => {
  if (!IS_WIN32) expect(modeOf(path)).toBe(mode);
};

/**
 * Create a file symlink; on Windows without symlink privilege (EPERM) fall
 * back to a directory junction, which exercises the same link-rejection
 * semantics. Returns "file" or "junction".
 */
const linkOutside = (outsideFile: string, outsideDir: string, linkPath: string, junctionPath: string): "file" | "junction" => {
  try {
    symlinkSync(outsideFile, linkPath);
    return "file";
  } catch (err) {
    if (!IS_WIN32) throw err;
    symlinkSync(outsideDir, junctionPath, "junction");
    return "junction";
  }
};

describe("writeAtomicBytes mode-at-open", () => {
  test("creates file at exactly 0600 with private contents", () => {
    const target = join(root, "private", "vault.key");
    writeAtomicBytes(target, new TextEncoder().encode("secret"), { mode: 0o600 });
    expectMode(target, 0o600);
    expectMode(join(root, "private"), 0o700);
    expect(readFileSync(target, "utf8")).toBe("secret");
  });

  test("honors explicit 0644 and replaces existing 0600 file at requested mode", () => {
    const target = join(root, "public.txt");
    writeAtomicBytes(target, new TextEncoder().encode("a"), { mode: 0o600 });
    expectMode(target, 0o600);
    writeAtomicBytes(target, new TextEncoder().encode("b"), { mode: 0o644, dirMode: 0o755 });
    expectMode(target, 0o644);
    expect(readFileSync(target, "utf8")).toBe("b");
  });

  test("writeNewFile is create-only at 0600", () => {
    const target = join(root, "once.key");
    writeNewFile(target, "k", { mode: 0o600 });
    expectMode(target, 0o600);
    expect(readFileSync(target, "utf8")).toBe("k");
    expect(() => writeNewFile(target, "k2", { mode: 0o600 })).toThrow();
  });
});

describe("assertPrivateKeyFileMode", () => {
  test("0600 key passes; looser mode rejected on POSIX, not bricked on Windows", () => {
    const key = join(root, "custody.key");
    writeAtomicBytes(key, new TextEncoder().encode("key-material"), { mode: 0o600 });
    expect(() => assertPrivateKeyFileMode(key, "test key")).not.toThrow();
    writeAtomicBytes(key, new TextEncoder().encode("key-material"), { mode: 0o644 });
    if (IS_WIN32) {
      // Synthetic 0666 stat mode must not brick Windows; ACLs govern there.
      expect(() => assertPrivateKeyFileMode(key, "test key")).not.toThrow();
    } else {
      expect(() => assertPrivateKeyFileMode(key, "test key")).toThrow(/0600/);
    }
    expect(() => assertPrivateKeyFileMode(join(root, "missing.key"), "test key")).toThrow(/not found/);
  });
});

describe("spawn executable resolution", () => {
  test("currentExecPath is spawnable; missing executable is a typed error, never raw ENOENT", () => {
    const version = spawnSyncProcess([currentExecPath(), "--version"]);
    expect(version.exitCode).toBe(0);
    expect(new TextDecoder().decode(version.stdout).trim().length).toBeGreaterThan(0);
    let caught: unknown;
    try {
      spawnSyncProcess(["capcli-nonexistent-executable-xyz"]);
    } catch (err) {
      caught = err;
    }
    if (!(caught instanceof Error)) throw new Error("expected spawn failure to throw an Error");
    expect(caught.name).toBe("CapcliDomainError");
    expect(caught.message).toContain("failed to spawn");
  });
});

describe("crypto vectors", () => {
  test("HMAC-SHA256 RFC 4231 test case 1", () => {
    const key = new Uint8Array(20).fill(0x0b);
    const digest = hmacSha256Bytes(key, "Hi There");
    expect(Buffer.from(digest).toString("hex")).toBe("b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
  });

  test("HMAC-SHA256 string key vector", () => {
    expect(hmacSha256Hex("key", "The quick brown fox jumps over the lazy dog")).toBe(
      "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8",
    );
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  test("AES-256-GCM round-trip with AAD; tamper fails", () => {
    const key = new Uint8Array(32).fill(7);
    const nonce = new Uint8Array(12).fill(3);
    const aad = new TextEncoder().encode("rel/path");
    const sealed = aes256GcmEncrypt(key, nonce, new TextEncoder().encode("plain"), { aad });
    expect(sealed.authTag.byteLength).toBe(16);
    expect(new TextDecoder().decode(aes256GcmDecrypt(key, nonce, sealed.ciphertext, sealed.authTag, { aad }))).toBe("plain");
    const tampered = new Uint8Array(sealed.ciphertext);
    tampered[0] = (tampered[0] ?? 0) ^ 1;
    expect(() => aes256GcmDecrypt(key, nonce, tampered, sealed.authTag, { aad })).toThrow();
  });

  test("base64 encode/decode round-trip and timing-safe equality", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    expect(encodeBase64(bytes)).toBe("AAEC+v8=");
    expect(encodeBase64(new Uint8Array([9, 0, 1, 2, 250, 255, 9]).subarray(1, 6))).toBe("AAEC+v8=");
    expect(decodeBase64(encodeBase64(bytes))).toEqual(bytes);
    expect(timingSafeTokenEq("token-a", "token-a")).toBe(true);
    expect(timingSafeTokenEq("token-a", "token-b")).toBe(false);
    expect(timingSafeTokenEq("short", "shorter-token")).toBe(false);
    expect(timingSafeEqBytes(bytes, new Uint8Array([0, 1, 2, 250, 255]))).toBe(true);
    expect(timingSafeEqBytes(bytes, new Uint8Array([0, 1]))).toBe(false);
  });
});

describe("path confinement", () => {
  test("readConfinedBytes rejects ../ escape and symlink", () => {
    const base = join(root, "ws");
    writeAtomicBytes(join(base, "ok.txt"), new TextEncoder().encode("ok"), { mode: 0o644 });
    writeAtomicBytes(join(base, "..foo.txt"), new TextEncoder().encode("dotfoo"), { mode: 0o644 });
    writeAtomicBytes(join(root, "outside.txt"), new TextEncoder().encode("no"), { mode: 0o644 });
    writeAtomicBytes(join(root, "outside-dir", "secret.txt"), new TextEncoder().encode("no"), { mode: 0o644 });
    expect(new TextDecoder().decode(readConfinedBytes(base, "ok.txt", 1024))).toBe("ok");
    expect(new TextDecoder().decode(readConfinedBytes(base, "..foo.txt", 1024))).toBe("dotfoo");
    expect(() => readConfinedBytes(base, "../outside.txt", 1024)).toThrow();
    const linkKind = linkOutside(join(root, "outside.txt"), join(root, "outside-dir"), join(base, "link.txt"), join(base, "linkdir"));
    expect(() => readConfinedBytes(base, linkKind === "file" ? "link.txt" : "linkdir/secret.txt", 1024)).toThrow();
  });

  test("writeConfinedClientFile rejects escape; isPathInsideDir honest", () => {
    const base = join(root, "client-ws");
    writeAtomicBytes(join(base, "seed.txt"), new TextEncoder().encode("s"), { mode: 0o644 });
    writeConfinedClientFile("out/result.txt", new TextEncoder().encode("r"), base);
    expectMode(join(base, "out", "result.txt"), 0o644);
    expect(readFileSync(join(base, "out", "result.txt"), "utf8")).toBe("r");
    expect(() => writeConfinedClientFile("../escape.txt", new TextEncoder().encode("x"), base)).toThrow();
    expect(isPathInsideDir(join(base, "seed.txt"), base)).toBe(true);
    expect(isPathInsideDir(join(root, "outside.txt"), base)).toBe(false);
  });

  test("walkDir reports kinds, skips dirs, never follows symlinks", () => {
    const base = join(root, "walk");
    writeAtomicBytes(join(base, "a.txt"), new TextEncoder().encode("a"), { mode: 0o644 });
    writeAtomicBytes(join(base, "sub", "b.txt"), new TextEncoder().encode("b"), { mode: 0o644 });
    writeAtomicBytes(join(base, "skipme", "c.txt"), new TextEncoder().encode("c"), { mode: 0o644 });
    const linkKind = linkOutside(join(base, "a.txt"), join(base, "sub"), join(base, "link.txt"), join(base, "linkdir"));
    const seen: string[] = [];
    const absByRel = new Map<string, string>();
    walkDir(
      base,
      (entry) => {
        seen.push(`${entry.kind}:${entry.relPath}`);
        absByRel.set(entry.relPath, entry.absPath);
        return undefined;
      },
      { skipDirs: new Set(["skipme"]) },
    );
    expect(seen).toContain("file:a.txt");
    expect(seen).toContain("file:sub/b.txt");
    expect(absByRel.get("a.txt")).toBe(join(base, "a.txt"));
    if (linkKind === "file") {
      expect(seen).toContain("symlink:link.txt");
    } else {
      expect(seen).toContain("symlink:linkdir");
      expect(seen).not.toContain("file:linkdir/b.txt");
    }
    expect(seen).not.toContain("file:skipme/c.txt");
  });
});

describe("socket peerUid honesty", () => {
  test("unix peerUid is the real uid or null, never spoofed", async () => {
    const sockPath = join(root, "peer.sock");
    let resolvePeer: (uid: number | null) => void = () => undefined;
    const peerSeen = new Promise<number | null>((resolvePromise) => {
      resolvePeer = resolvePromise;
    });
    const listener = listenSocket({
      unix: sockPath,
      socket: {
        open: (socket) => resolvePeer(socket.peerUid()),
        data: () => undefined,
      },
    });
    try {
      const client = await connectSocket({ unix: `unix://${sockPath}`, socket: { data: () => undefined } });
      const uid = await peerSeen;
      // Honest contract: either kernel uid (== ours for a self-connect) or null.
      // Windows has no AF_UNIX peer credential: always null there.
      if (IS_WIN32) expect(uid).toBeNull();
      if (uid !== null) {
        expect(typeof process.getuid).toBe("function");
        expect(uid).toBe(process.getuid?.() ?? -1);
      } else {
        expect(uid).toBeNull();
      }
      const clientUid = client.peerUid();
      expect(clientUid === null || clientUid === (process.getuid?.() ?? -1)).toBe(true);
      client.end();
    } finally {
      await listener.stop(true);
    }
    expect(existsSync(sockPath)).toBe(false);
  });

  test("probe file fixture sanity (writeFileSync import used)", () => {
    const p = join(root, "fixture.txt");
    writeFileSync(p, "x");
    expect(modeOf(p)).toBeGreaterThan(0);
  });
});

describe("zstdDecompressBytesCapped", () => {
  const raw = new Uint8Array(100_000).fill(65);
  const compressed = zstdCompressBytes(raw);

  test("round-trips at exactly the cap and rejects one byte over", () => {
    expect(zstdDecompressBytesCapped(compressed, raw.byteLength)).toEqual(raw);
    expect(() => zstdDecompressBytesCapped(compressed, raw.byteLength - 1)).toThrow("decompressed bytes exceed 99999");
  });

  test("empty output fits a zero cap; non-empty does not", () => {
    expect(zstdDecompressBytesCapped(zstdCompressBytes(new Uint8Array()), 0)).toEqual(new Uint8Array());
    expect(() => zstdDecompressBytesCapped(compressed, 0)).toThrow("decompressed bytes exceed 0");
  });

  test("corrupt input rethrows the decoder error, invalid cap is a contract violation", () => {
    expect(() => zstdDecompressBytesCapped(new Uint8Array([1, 2, 3]), 1000)).toThrow();
    expect(() => zstdDecompressBytesCapped(compressed, -1)).toThrow("non-negative integer");
    expect(() => zstdDecompressBytesCapped(compressed, 1.5)).toThrow("non-negative integer");
  });
});
