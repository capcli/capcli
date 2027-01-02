import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type TrustBundleFilesInput,
  assertUnsignedBundleAllowed,
  localBundleSigningKeyPath,
  resolveBundlePublicKeyPin,
  resolveBundleTrust,
  signBundleFiles,
  verifyBundleFiles,
} from "@capcli/engine";
import { generateEd25519KeyPairSync, writePrivateKeyFileAtomic } from "@capcli/runtime";

const enc = new TextEncoder();
const IS_WIN32 = process.platform === "win32";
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

const makeStateDir = (diskEnv: string | null = null): string => {
  const stateDir = mkdtempSync(join(tmpdir(), "capcli-bundle-trust-"));
  writePrivateKeyFileAtomic(localBundleSigningKeyPath(stateDir), generateEd25519KeyPairSync().privateKeyPem);
  if (diskEnv !== null) {
    mkdirSync(join(stateDir, "private"), { recursive: true });
    writeFileSync(join(stateDir, "private", "instance.json"), JSON.stringify({ env: diskEnv }));
  }
  return stateDir;
};

const files = (): TrustBundleFilesInput => ({
  bundle_sha256: "c".repeat(64),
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
        const trust = resolveBundleTrust(stateDir, "apply", "dev");
        expect(trust.anchor).toEqual({ mode: "pinned", public_key: pair.publicKeyBase64 });
        expect(trust.pinned_public_key).toBe(pair.publicKeyBase64);
        expect(trust.unsigned).toBeNull();
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("public key pin derives from the local signing key without exposing it", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "capcli-bundle-trust-pin-"));
    try {
      const pair = generateEd25519KeyPairSync();
      withTrustEnv({}, () => {
        expect(resolveBundlePublicKeyPin(stateDir)).toBeUndefined();
        writePrivateKeyFileAtomic(localBundleSigningKeyPath(stateDir), pair.privateKeyPem);
        expect(resolveBundlePublicKeyPin(stateDir)).toBe(pair.publicKeyBase64);
      });
      withTrustEnv({ CAPCLI_BUNDLE_PUBKEY: pair.publicKeyBase64 }, () => {
        expect(resolveBundlePublicKeyPin(stateDir)).toBe(pair.publicKeyBase64);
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
        const trust = resolveBundleTrust(stateDir, "apply", "dev");
        expect(trust.anchor).toEqual({ mode: "local_key", key_path: keyPath, custody: "explicit" });
        expect(trust.sign_key).toEqual({ mode: "local_key", key_path: keyPath, custody: "explicit" });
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
        const trust = resolveBundleTrust(stateDir, "apply", "dev");
        expect(trust.anchor).toEqual({ mode: "local_key", key_path: localBundleSigningKeyPath(stateDir), custody: "default" });
        expect(trust.unsigned).toBeNull();
        expect(trust.unsigned_rejection).toContain("CAPCLI_ALLOW_UNSIGNED_BUNDLE=1");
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
          const trust = resolveBundleTrust(stateDir, "hydrate", env);
          expect(trust.unsigned).toEqual({ mode: "allow_unsigned", env, context: "hydrate" });
          expect(verifyBundleFiles({ ...files(), sig_text: null }, trust)).toEqual({ unsigned: true });
        });
      } finally {
        rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
    const prodDir = makeStateDir("prod");
    try {
      withTrustEnv({ CAPCLI_ALLOW_UNSIGNED_BUNDLE: "1" }, () => {
        const trust = resolveBundleTrust(prodDir, "apply", "prod");
        expect(trust.unsigned).toBeNull();
        expect(trust.unsigned_rejection).toContain("not honored in prod");
        expect(() => verifyBundleFiles({ ...files(), sig_text: null }, trust)).toThrow("not honored in prod");
      });
      expect(() => assertUnsignedBundleAllowed("prod", true, "apply")).toThrow("not honored in prod");
      expect(assertUnsignedBundleAllowed("sim", true, "apply")).toEqual({ mode: "allow_unsigned", env: "sim", context: "apply" });
    } finally {
      rmSync(prodDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("runtimeEnv is authoritative; disk instance.json env is ignored both ways", () => {
    const diskDev = makeStateDir("dev");
    const diskProd = makeStateDir("prod");
    try {
      withTrustEnv({ CAPCLI_ALLOW_UNSIGNED_BUNDLE: "1" }, () => {
        const prodTrust = resolveBundleTrust(diskDev, "apply", "prod");
        expect(prodTrust.unsigned).toBeNull();
        expect(prodTrust.unsigned_rejection).toContain("not honored in prod");
        const devTrust = resolveBundleTrust(diskProd, "apply", "dev");
        expect(devTrust.unsigned).toEqual({ mode: "allow_unsigned", env: "dev", context: "apply" });
      });
    } finally {
      rmSync(diskDev, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      rmSync(diskProd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("unsigned rejected without opt-in", () => {
    const stateDir = makeStateDir("dev");
    try {
      withTrustEnv({}, () => {
        const trust = resolveBundleTrust(stateDir, "apply", "dev");
        expect(() => verifyBundleFiles({ ...files(), sig_text: null }, trust)).toThrow("unsigned bundle rejected");
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe("bundle trust sign/verify", () => {
  test("signing never mints a key; init-created key (mode 0600 on POSIX) round-trips sign/verify", () => {
    const stateDir = makeStateDir("dev");
    try {
      withTrustEnv({}, () => {
        const trust = resolveBundleTrust(stateDir, "apply", "dev");
        const sigText = signBundleFiles(files(), trust);
        const keyPath = localBundleSigningKeyPath(stateDir);
        expectSigningKeyMode(keyPath);
        expect(verifyBundleFiles({ ...files(), sig_text: sigText }, trust)).toEqual({ unsigned: false });
        const bareDir = mkdtempSync(join(tmpdir(), "capcli-bundle-trust-bare-"));
        try {
          expect(() => signBundleFiles(files(), resolveBundleTrust(bareDir, "apply", "dev"))).toThrow("never mints a trust anchor");
          expect(() => readFileSync(localBundleSigningKeyPath(bareDir), "utf8")).toThrow();
        } finally {
          rmSync(bareDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("writePrivateKeyFileAtomic writes the key (mode 0600 on POSIX)", () => {
    const stateDir = makeStateDir();
    try {
      const pair = generateEd25519KeyPairSync();
      const keyPath = join(stateDir, "private", "keys", "bundle-signing.key");
      writePrivateKeyFileAtomic(keyPath, pair.privateKeyPem);
      expect(readFileSync(keyPath, "utf8")).toBe(pair.privateKeyPem);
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
        sigText = signBundleFiles(files(), resolveBundleTrust(signerDir, "apply", "dev"));
        signBundleFiles(files(), resolveBundleTrust(verifierDir, "apply", "dev"));
      });
      withTrustEnv({ CAPCLI_ALLOW_UNSIGNED_BUNDLE: "1" }, () => {
        const trust = resolveBundleTrust(verifierDir, "apply", "dev");
        expect(trust.unsigned).not.toBeNull();
        expect(() => verifyBundleFiles({ ...files(), sig_text: sigText }, trust)).toThrow("bundle signed by unpinned key");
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
        const trust = resolveBundleTrust(stateDir, "apply", "dev");
        const sigText = signBundleFiles(files(), trust);
        const tampered = files();
        const bad: TrustBundleFilesInput = {
          bundle_sha256: tampered.bundle_sha256,
          files: { ...tampered.files, "cells/order.js": enc.encode("export const x = 1;\n") },
        };
        expect(() => verifyBundleFiles({ ...bad, sig_text: sigText }, trust)).toThrow("bundle signature");
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
