import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, canonicalizeJcs } from "@capcli/protocol";
import { generateEd25519KeyPairSync, writePrivateKeyFileAtomic } from "@capcli/runtime";
import { loadStagedBundle } from "../src/bundle-staged.wire.js";
import {
  type TrustBundleFilesInput,
  assertUnsignedBundleAllowed,
  localBundleSigningKeyPath,
  resolveBundlePublicKeyPin,
  resolveBundleTrust,
  signBundleFiles,
  verifyBundleFiles,
} from "../src/bundle-trust.wire.js";
import { initRuntimeMeta, openEngineStore } from "../src/instance.wire.js";
import { loadRuntimeSnapshot, loadRuntimeSnapshotFromStateDir } from "../src/runtime-snapshot.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-engine-trust-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const SHA = "a".repeat(64);
const enc = new TextEncoder();
const registry_json = canonicalizeJcs({
  bundle_sha256: SHA,
  limits: { ...DEFAULT_SYSTEM_LIMITS },
  blobs: { ...DEFAULT_SYSTEM_BLOBS },
  cells: {},
  views: {},
  resources: {},
});
const bundleFiles = (): TrustBundleFilesInput => ({
  bundle_sha256: SHA,
  files: {
    "registry.json": enc.encode(registry_json),
    "contracts.d.ts": enc.encode("export {};\n"),
    "vault_refs.json": enc.encode("[]"),
    "views/root_view.sql": enc.encode("SELECT id FROM cells"),
  },
});
const CONFIG = canonicalizeJcs({
  env: "dev",
  mirror_sync: false,
  topology_mode: "standalone",
  journal_archive_mode: "disabled",
  sim: { mode: "mock" },
  endpoints: {},
  vault: { backend: "plaintext" },
  max_workers: 2,
  profile: "embedded",
  servers: [],
});

const withTrustEnv = (vars: Readonly<Record<string, string>>, fn: () => void): void => {
  const keys = ["CAPCLI_BUNDLE_PUBKEY", "CAPCLI_BUNDLE_SIGNING_KEY", "CAPCLI_ALLOW_UNSIGNED_BUNDLE"] as const;
  const prev = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  for (const [key, value] of Object.entries(vars)) process.env[key] = value;
  try {
    fn();
  } finally {
    for (const key of keys) {
      const before = prev.get(key);
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    }
  }
};

describe("bundle trust in engine", () => {
  test("sign then verify round-trips; tampered bytes and unsigned prod fail closed", () => {
    const stateDir = makeDir();
    const pair = generateEd25519KeyPairSync();
    writePrivateKeyFileAtomic(localBundleSigningKeyPath(stateDir), pair.privateKeyPem);
    withTrustEnv({}, () => {
      expect(resolveBundlePublicKeyPin(stateDir)).toBe(pair.publicKeyBase64);
      const trust = resolveBundleTrust(stateDir, "apply", "dev");
      const sig_text = signBundleFiles(bundleFiles(), trust);
      expect(verifyBundleFiles({ ...bundleFiles(), sig_text }, trust)).toEqual({ unsigned: false });
      const tampered = bundleFiles();
      expect(() =>
        verifyBundleFiles(
          { ...tampered, files: { ...tampered.files, "contracts.d.ts": enc.encode("export const x = 1;\n") }, sig_text },
          trust,
        ),
      ).toThrow();
      expect(() => verifyBundleFiles({ ...bundleFiles(), sig_text: null }, resolveBundleTrust(stateDir, "apply", "prod"))).toThrow();
    });
    withTrustEnv({ CAPCLI_ALLOW_UNSIGNED_BUNDLE: "1" }, () => {
      expect(assertUnsignedBundleAllowed("dev", true, "apply")).toEqual({ mode: "allow_unsigned", env: "dev", context: "apply" });
      expect(() => assertUnsignedBundleAllowed("prod", true, "apply")).toThrow();
    });
  });

  test("loadStagedBundle verifies signature and rejects unexpected files", () => {
    const stateDir = makeDir();
    const pair = generateEd25519KeyPairSync();
    writePrivateKeyFileAtomic(localBundleSigningKeyPath(stateDir), pair.privateKeyPem);
    const bundlesDir = join(stateDir, "public", "bundles");
    const bundleDir = join(bundlesDir, SHA);
    mkdirSync(join(bundleDir, "views"), { recursive: true });
    withTrustEnv({}, () => {
      const sig_text = signBundleFiles(bundleFiles(), resolveBundleTrust(stateDir, "apply", "dev"));
      writeFileSync(join(bundleDir, "registry.json"), registry_json);
      writeFileSync(join(bundleDir, "contracts.d.ts"), "export {};\n");
      writeFileSync(join(bundleDir, "vault_refs.json"), "[]");
      writeFileSync(join(bundleDir, "views", "root_view.sql"), "SELECT id FROM cells");
      writeFileSync(join(bundleDir, "bundle.sig.json"), sig_text);
      const staged = loadStagedBundle(bundlesDir, SHA, "dev");
      expect(staged.bundle_sha256).toBe(SHA);
      expect(staged.bundle_unsigned).toBe(false);
      expect(Object.keys(staged.cell_js_files)).toEqual(["views/root_view.sql"]);
      writeFileSync(join(bundleDir, "evil.txt"), "x");
      expect(() => loadStagedBundle(bundlesDir, SHA, "dev")).toThrow();
    });
  });

  test("runtime snapshot loads from store and state dir with snake fields and default views", () => {
    const stateDir = makeDir();
    const store = openEngineStore(join(stateDir, "private", "capcli.db"), { kind: "bootstrap" });
    try {
      initRuntimeMeta(store, "inst_trust", CONFIG);
      const snap = loadRuntimeSnapshot(store, stateDir, { hydrate: false });
      expect(snap.active_bundle_sha).toBeNull();
      expect(snap.db_path).toBe(store.db_path);
      expect(snap.sim_mode).toBe("mock");
      expect(snap.max_workers).toBe(2);
      expect(snap.vault_backend).toBe("plaintext");
      expect(snap.view_defs["pending_applies"]?.root_only).toBe(true);
    } finally {
      store.close();
    }
    const fromDir = loadRuntimeSnapshotFromStateDir(stateDir);
    expect(fromDir.env).toBe("dev");
    expect(fromDir.journal_archive_dir).toBeNull();
  });
});
