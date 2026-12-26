import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateEd25519KeyPairSync } from "@capcli/runtime";
import { localBundleSigningKeyPath } from "../src/bundle-fs.wire.js";
import {
  type TrustBundleFilesInput,
  assertUnsignedBundleAllowed,
  resolveBundleTrust,
  signBundleFiles,
  verifyBundleFiles,
  writeBundleSigningKeyAtomic,
} from "../src/bundle-trust.wire.js";

const enc = new TextEncoder();
const IS_WIN32 = process.platform === "win32";
// POSIX: the signing key is exactly 0600. Windows: mode bits are synthetic
// (0666, or 0444 when read-only) and the ACL governs access, so assert the
// key exists and stays writable instead of claiming a 0600 Windows lacks.
const expectSigningKeyMode = (keyPath: string): void => {
  const mode = statSync(keyPath).mode & 0o777;
  if (IS_WIN32) expect(mode & 0o200).not.toBe(0);
  else expect(mode).toBe(0o600);
};

const ENV_KEYS = ["CAPCLI_BUNDLE_PUBKEY", "CAPCLI_BUNDLE_SIGNING_KEY", "CAPCLI_ALLOW_UNSIGNED_BUNDLE"] as const;

const withTrustEnv = (vars: Readonly<Record<string, string>>, fn: () => void): void => {
  const prev = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(vars)) process.env[key] = value;
  try {
    fn();
  } finally {
    for (const key of ENV_KEYS) {
      const before = prev.get(key);
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    }
  }
};

const makeStateDir = (env: string | null): string => {
  const stateDir = mkdtempSync(join(tmpdir(), "capcli-bundle-trust-"));
  if (env !== null) {
    mkdirSync(join(stateDir, "private"), { recursive: true });
    writeFileSync(join(stateDir, "private", "instance.json"), JSON.stringify({ env }));
  }
  return stateDir;
};

const files = (): TrustBundleFilesInput => ({
  bundleSha256: "c".repeat(64),
  files: {
    "registry.json": enc.encode(`{"bundle_sha256":"${"c".repeat(64)}"}`),
    "contracts.d.ts": enc.encode('declare module "@capcli/sdk" {}\nexport {};\n'),
    "vault_refs.json": enc.encode("[]"),
    "cells/order.js": enc.encode("export {};\n"),
  },
});

describe("bundle trust policy resolution", () => {
  test("pinned mode from CAPCLI_BUNDLE_PUBKEY anchors verification", () => {
    const stateDir = makeStateDir("dev");
    try {
      const pair = generateEd25519KeyPairSync();
      withTrustEnv({ CAPCLI_BUNDLE_PUBKEY: pair.publicKeyBase64 }, () => {
        const trust = resolveBundleTrust(stateDir, "apply");
        expect(trust.anchor).toEqual({ mode: "pinned", publicKey: pair.publicKeyBase64 });
        expect(trust.pinnedPublicKey).toBe(pair.publicKeyBase64);
        expect(trust.unsigned).toBeNull();
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("local_key explicit custody from CAPCLI_BUNDLE_SIGNING_KEY must pre-exist", () => {
    const stateDir = makeStateDir("dev");
    try {
      const keyPath = join(stateDir, "explicit.key");
      withTrustEnv({ CAPCLI_BUNDLE_SIGNING_KEY: keyPath }, () => {
        const trust = resolveBundleTrust(stateDir, "apply");
        expect(trust.anchor).toEqual({ mode: "local_key", keyPath, custody: "explicit" });
        expect(trust.signKey).toEqual({ mode: "local_key", keyPath, custody: "explicit" });
        expect(() => signBundleFiles(files(), trust)).toThrow("bundle signing key not found at CAPCLI_BUNDLE_SIGNING_KEY path");
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("local_key default custody is the state key path", () => {
    const stateDir = makeStateDir("dev");
    try {
      withTrustEnv({}, () => {
        const trust = resolveBundleTrust(stateDir, "apply");
        expect(trust.anchor).toEqual({ mode: "local_key", keyPath: localBundleSigningKeyPath(stateDir), custody: "default" });
        expect(trust.unsigned).toBeNull();
        expect(trust.unsignedRejection).toContain("CAPCLI_ALLOW_UNSIGNED_BUNDLE=1");
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("allow_unsigned modes: dev and sim accepted, prod rejected even with opt-in", () => {
    for (const env of ["dev", "sim"] as const) {
      const stateDir = makeStateDir(env);
      try {
        withTrustEnv({ CAPCLI_ALLOW_UNSIGNED_BUNDLE: "1" }, () => {
          const trust = resolveBundleTrust(stateDir, "hydrate");
          expect(trust.unsigned).toEqual({ mode: "allow_unsigned", env, context: "hydrate" });
          expect(verifyBundleFiles({ ...files(), sigText: null }, trust)).toEqual({ unsigned: true });
        });
      } finally {
        rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
    const prodDir = makeStateDir("prod");
    try {
      withTrustEnv({ CAPCLI_ALLOW_UNSIGNED_BUNDLE: "1" }, () => {
        const trust = resolveBundleTrust(prodDir, "apply");
        expect(trust.unsigned).toBeNull();
        expect(trust.unsignedRejection).toContain("not honored in prod");
        expect(() => verifyBundleFiles({ ...files(), sigText: null }, trust)).toThrow("not honored in prod");
      });
      expect(() => assertUnsignedBundleAllowed("prod", true, "apply")).toThrow("not honored in prod");
      expect(assertUnsignedBundleAllowed("sim", true, "apply")).toEqual({ mode: "allow_unsigned", env: "sim", context: "apply" });
    } finally {
      rmSync(prodDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("unsigned rejected without opt-in", () => {
    const stateDir = makeStateDir("dev");
    try {
      withTrustEnv({}, () => {
        const trust = resolveBundleTrust(stateDir, "apply");
        expect(() => verifyBundleFiles({ ...files(), sigText: null }, trust)).toThrow("unsigned bundle rejected");
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe("bundle trust sign/verify", () => {
  test("default key auto-creates (mode 0600 on POSIX) and round-trips sign/verify", () => {
    const stateDir = makeStateDir("dev");
    try {
      withTrustEnv({}, () => {
        const trust = resolveBundleTrust(stateDir, "apply");
        const sigText = signBundleFiles(files(), trust);
        const keyPath = localBundleSigningKeyPath(stateDir);
        expectSigningKeyMode(keyPath);
        expect(verifyBundleFiles({ ...files(), sigText }, trust)).toEqual({ unsigned: false });
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("writeBundleSigningKeyAtomic writes the key (mode 0600 on POSIX)", () => {
    const stateDir = makeStateDir(null);
    try {
      const pair = generateEd25519KeyPairSync();
      const keyPath = join(stateDir, "private", "keys", "bundle-signing.key");
      const written = writeBundleSigningKeyAtomic(keyPath, pair.privateKeyPem);
      expect(written).toBe(pair.privateKeyPem);
      expectSigningKeyMode(keyPath);
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("signed bundle from an unpinned key is rejected even under allow_unsigned", () => {
    const signerDir = makeStateDir("dev");
    const verifierDir = makeStateDir("dev");
    try {
      let sigText = "";
      withTrustEnv({}, () => {
        sigText = signBundleFiles(files(), resolveBundleTrust(signerDir, "apply"));
        // Verifier auto-creates its own different default key, then verifies
        // with allow-unsigned on: a present signature is never bypassed.
        signBundleFiles(files(), resolveBundleTrust(verifierDir, "apply"));
      });
      withTrustEnv({ CAPCLI_ALLOW_UNSIGNED_BUNDLE: "1" }, () => {
        const trust = resolveBundleTrust(verifierDir, "apply");
        expect(trust.unsigned).not.toBeNull();
        expect(() => verifyBundleFiles({ ...files(), sigText }, trust)).toThrow("bundle signed by unpinned key");
      });
    } finally {
      rmSync(signerDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      rmSync(verifierDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("tampered signed file is rejected", () => {
    const stateDir = makeStateDir("dev");
    try {
      withTrustEnv({}, () => {
        const trust = resolveBundleTrust(stateDir, "apply");
        const sigText = signBundleFiles(files(), trust);
        const tampered = files();
        const bad: TrustBundleFilesInput = {
          bundleSha256: tampered.bundleSha256,
          files: { ...tampered.files, "cells/order.js": enc.encode("export const x = 1;\n") },
        };
        expect(() => verifyBundleFiles({ ...bad, sigText }, trust)).toThrow("bundle signature");
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
