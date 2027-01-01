import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initRuntimeMeta, openEngineStore, withTableOwnerDb } from "@capcli/engine";
import { canonicalizeJcs, parseSystemManifest } from "@capcli/protocol";
import { generateEd25519KeyPairSync } from "@capcli/runtime";
import { buildBundleMetadata, loadStagedBundle, materializeStagedBundle, signStagedBundle } from "../src/bundle.wire.js";
import { insertPendingApply, refreshPendingApplyBase, transitionPendingApply } from "../src/pending-apply.wire.js";
import { proveViewEntryCore } from "../src/sql-proof.core.js";

const enc = new TextEncoder();
const VIEW_SQL =
  "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key ORDER BY id ASC LIMIT :limit";

const makeStaged = (bundlesDir: string) =>
  buildBundleMetadata({
    archive: { entries: [{ path: "cells/order.ts", bytes: enc.encode("export const order = 1;\n") }] },
    bundleDir: bundlesDir,
    systemManifest: parseSystemManifest(null),
    cells: {},
    views: { v_signals: proveViewEntryCore("v_signals", VIEW_SQL, {}) },
    resources: {},
    externalViews: {},
    cellJsFiles: { "cells/order.js": enc.encode("export const order = 1;\n"), "views/v_signals.sql": enc.encode(VIEW_SQL) },
    vaultRefs: ["vault://probe_secret"],
  });

const writeKey = (stateDir: string): void => {
  mkdirSync(join(stateDir, "private", "keys"), { recursive: true });
  writeFileSync(join(stateDir, "private", "keys", "bundle-signing.key"), generateEd25519KeyPairSync().privateKeyPem, {
    mode: 0o600,
  });
};

describe("bundle byte integrity", () => {
  test("tampered registry and vault_refs on disk are rewritten exact before signing, never signed as-is", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "capcli-byte-integrity-"));
    try {
      writeKey(stateDir);
      const bundlesDir = join(stateDir, "public", "bundles");
      const staged = makeStaged(bundlesDir);
      const bundleDir = join(bundlesDir, staged.bundle_sha256);
      mkdirSync(join(bundleDir, "cells"), { recursive: true });
      mkdirSync(join(bundleDir, "views"), { recursive: true });
      const tamperedRegistry = canonicalizeJcs(staged.registry).replace('"timeout_ms":10000', '"timeout_ms":10001');
      writeFileSync(join(bundleDir, "registry.json"), tamperedRegistry);
      writeFileSync(join(bundleDir, "contracts.d.ts"), staged.contracts_dts);
      writeFileSync(join(bundleDir, "vault_refs.json"), "[]");
      writeFileSync(join(bundleDir, "cells", "order.js"), "export const order = 1;\n");
      writeFileSync(join(bundleDir, "views", "v_signals.sql"), VIEW_SQL);
      materializeStagedBundle(bundlesDir, staged, "dev");
      expect(readFileSync(join(bundleDir, "registry.json"), "utf8")).toBe(canonicalizeJcs(staged.registry));
      expect(readFileSync(join(bundleDir, "vault_refs.json"), "utf8")).toBe(canonicalizeJcs(["vault://probe_secret"]));
      expect(loadStagedBundle(bundlesDir, staged.bundle_sha256, "dev").vault_refs).toEqual(["vault://probe_secret"]);
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("post-materialize tamper of registry, vault_refs, or an extra file is rejected on load", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "capcli-byte-integrity-"));
    try {
      writeKey(stateDir);
      const bundlesDir = join(stateDir, "public", "bundles");
      const staged = makeStaged(bundlesDir);
      materializeStagedBundle(bundlesDir, staged, "dev");
      const bundleDir = join(bundlesDir, staged.bundle_sha256);
      const registryPath = join(bundleDir, "registry.json");
      const original = readFileSync(registryPath, "utf8");
      writeFileSync(registryPath, original.replace('"timeout_ms":10000', '"timeout_ms":10001'));
      expect(() => loadStagedBundle(bundlesDir, staged.bundle_sha256, "dev")).toThrow();
      writeFileSync(registryPath, original);
      writeFileSync(join(bundleDir, "evil.js"), "export {};\n");
      expect(() => loadStagedBundle(bundlesDir, staged.bundle_sha256, "dev")).toThrow("unexpected file");
      rmSync(join(bundleDir, "evil.js"));
      expect(loadStagedBundle(bundlesDir, staged.bundle_sha256, "dev").bundle_sha256).toBe(staged.bundle_sha256);
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("unsigned-from-disk staged bundle is not re-signed without unsigned policy; signing never mints a key", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "capcli-byte-integrity-"));
    const prev = process.env["CAPCLI_ALLOW_UNSIGNED_BUNDLE"];
    Reflect.deleteProperty(process.env, "CAPCLI_ALLOW_UNSIGNED_BUNDLE");
    try {
      const bundlesDir = join(stateDir, "public", "bundles");
      const staged = makeStaged(bundlesDir);
      expect(() => signStagedBundle(stateDir, staged, "dev")).toThrow("never mints a trust anchor");
      expect(existsSync(join(stateDir, "private", "keys", "bundle-signing.key"))).toBe(false);
      writeKey(stateDir);
      const unsignedFromDisk = { ...staged, bundle_sig_json: null, bundle_unsigned: true };
      expect(() => materializeStagedBundle(bundlesDir, unsignedFromDisk, "dev")).toThrow("unsigned bundle rejected");
      expect(() => materializeStagedBundle(bundlesDir, unsignedFromDisk, "prod")).toThrow("unsigned bundle rejected");
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, "CAPCLI_ALLOW_UNSIGNED_BUNDLE");
      else process.env["CAPCLI_ALLOW_UNSIGNED_BUNDLE"] = prev;
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("pending apply base refreshes on re-stage and rejects non-pending rows", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "capcli-pending-base-"));
    const store = openEngineStore(join(stateDir, "private", "state.db"), { kind: "bootstrap" });
    try {
      initRuntimeMeta(
        store,
        "inst_pending_base",
        JSON.stringify({
          env: "dev",
          profile: "embedded",
          servers: [],
          mirror_sync: false,
          topology_mode: "standalone",
          journal_archive_mode: "disabled",
          sim: { mode: "mock" },
          endpoints: {},
          vault: { backend: "plaintext" },
          max_workers: 2,
        }),
      );
      const row = {
        id: "pending_x",
        root_id: "root",
        bundle_sha256: "a".repeat(64),
        base_bundle_sha: "b".repeat(64),
        env: "dev" as const,
        change_class: "additive_surface" as const,
        proposed_by: "test",
        created_at: 1,
        status: "pending" as const,
      };
      withTableOwnerDb(store, "pending_applies", "rw", (db) => insertPendingApply(db, row, 1));
      const refreshed = withTableOwnerDb(store, "pending_applies", "rw", (db) =>
        refreshPendingApplyBase(db, "pending_x", "c".repeat(64), 2),
      );
      expect(refreshed.base_bundle_sha).toBe("c".repeat(64));
      expect(refreshed.created_at).toBe(2);
      withTableOwnerDb(store, "pending_applies", "rw", (db) => transitionPendingApply(db, "pending_x", "rejected", 3));
      expect(() => withTableOwnerDb(store, "pending_applies", "rw", (db) => refreshPendingApplyBase(db, "pending_x", null, 4))).toThrow(
        "is not pending",
      );
      expect(() => withTableOwnerDb(store, "pending_applies", "rw", (db) => refreshPendingApplyBase(db, "pending_x", null, -1))).toThrow(
        "now_ms",
      );
    } finally {
      store.close();
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
