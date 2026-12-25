import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aes256GcmDecrypt,
  aes256GcmEncrypt,
  connectSocket,
  decodeBase64,
  encodeBase64,
  hmacSha256Bytes,
  hmacSha256Hex,
  isPathInsideDir,
  listenSocket,
  readConfinedBytes,
  sha256Hex,
  timingSafeEqBytes,
  timingSafeTokenEq,
  walkDir,
  writeAtomicBytes,
  writeConfinedClientFile,
  writeNewFile,
  zstdCompressBytes,
  zstdDecompressBytesCapped,
} from "../src/index.js";

const root = mkdtempSync(join(tmpdir(), "capcli-runtime-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const modeOf = (path: string): number => statSync(path).mode & 0o777;

describe("writeAtomicBytes mode-at-open", () => {
  test("creates file at exactly 0600 with private contents", () => {
    const target = join(root, "private", "vault.key");
    writeAtomicBytes(target, new TextEncoder().encode("secret"), { mode: 0o600 });
    expect(modeOf(target)).toBe(0o600);
    expect(modeOf(join(root, "private"))).toBe(0o700);
  });

  test("honors explicit 0644 and replaces existing 0600 file at requested mode", () => {
    const target = join(root, "public.txt");
    writeAtomicBytes(target, new TextEncoder().encode("a"), { mode: 0o600 });
    expect(modeOf(target)).toBe(0o600);
    writeAtomicBytes(target, new TextEncoder().encode("b"), { mode: 0o644, dirMode: 0o755 });
    expect(modeOf(target)).toBe(0o644);
  });

  test("writeNewFile is create-only at 0600", () => {
    const target = join(root, "once.key");
    writeNewFile(target, "k", { mode: 0o600 });
    expect(modeOf(target)).toBe(0o600);
    expect(() => writeNewFile(target, "k2", { mode: 0o600 })).toThrow();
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
    writeAtomicBytes(join(root, "outside.txt"), new TextEncoder().encode("no"), { mode: 0o644 });
    expect(new TextDecoder().decode(readConfinedBytes(base, "ok.txt", 1024))).toBe("ok");
    expect(() => readConfinedBytes(base, "../outside.txt", 1024)).toThrow();
    symlinkSync(join(root, "outside.txt"), join(base, "link.txt"));
    expect(() => readConfinedBytes(base, "link.txt", 1024)).toThrow();
  });

  test("writeConfinedClientFile rejects escape; isPathInsideDir honest", () => {
    const base = join(root, "client-ws");
    writeAtomicBytes(join(base, "seed.txt"), new TextEncoder().encode("s"), { mode: 0o644 });
    writeConfinedClientFile("out/result.txt", new TextEncoder().encode("r"), base);
    expect(modeOf(join(base, "out", "result.txt"))).toBe(0o644);
    expect(() => writeConfinedClientFile("../escape.txt", new TextEncoder().encode("x"), base)).toThrow();
    expect(isPathInsideDir(join(base, "seed.txt"), base)).toBe(true);
    expect(isPathInsideDir(join(root, "outside.txt"), base)).toBe(false);
  });

  test("walkDir reports kinds, skips dirs, never follows symlinks", () => {
    const base = join(root, "walk");
    writeAtomicBytes(join(base, "a.txt"), new TextEncoder().encode("a"), { mode: 0o644 });
    writeAtomicBytes(join(base, "sub", "b.txt"), new TextEncoder().encode("b"), { mode: 0o644 });
    writeAtomicBytes(join(base, "skipme", "c.txt"), new TextEncoder().encode("c"), { mode: 0o644 });
    symlinkSync(join(base, "a.txt"), join(base, "link.txt"));
    const seen: string[] = [];
    walkDir(
      base,
      (entry) => {
        seen.push(`${entry.kind}:${entry.relPath}`);
        return undefined;
      },
      { skipDirs: new Set(["skipme"]) },
    );
    expect(seen).toContain("file:a.txt");
    expect(seen).toContain("file:sub/b.txt");
    expect(seen).toContain("symlink:link.txt");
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
      const client = await connectSocket({ unix: sockPath, socket: { data: () => undefined } });
      const uid = await peerSeen;
      // Honest contract: either kernel uid (== ours for a self-connect) or null.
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
