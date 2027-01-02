import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundleMetadata, materializeStagedBundle } from "@capcli/governance";
import { DiagCode, parseSystemManifest } from "@capcli/protocol";
import { readExportedBundleDir } from "../src/bundle-export.wire.js";
import { exportVerifyClientFiles } from "../src/bundle.wire.js";
import { ensureBundleSigningKey } from "../src/init.wire.js";

const enc = new TextEncoder();
const VIEW_SQL =
  "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key ORDER BY id ASC LIMIT :limit";

describe("exported bundle signature verification", () => {
  test("signed export verifies, tampered or unsigned export is rejected", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "capcli-bundle-export-"));
    const exportDir = mkdtempSync(join(tmpdir(), "capcli-bundle-exported-"));
    try {
      ensureBundleSigningKey(stateDir);
      const bundlesDir = join(stateDir, "public", "bundles");
      const staged = buildBundleMetadata({
        archive: { entries: [{ path: "cells/order.ts", bytes: enc.encode("export const order = 1;\n") }] },
        bundle_dir: bundlesDir,
        system_manifest: parseSystemManifest(null),
        cells: {},
        views: {
          v_signals: {
            key_col: "id",
            optional_params: [],
            fence_cols: ["id"],
            volatile_cols: [],
            secret_cols: [],
            root_only: false,
            columns: [{ name: "id", type: "string", field_class: "key" }],
            params: [],
          },
        },
        resources: {},
        external_views: {},
        cell_js_files: { "cells/order.js": enc.encode("export const order = 1;\n"), "views/v_signals.sql": enc.encode(VIEW_SQL) },
        vault_refs: [],
      });
      materializeStagedBundle(bundlesDir, staged, "dev");
      const stagedDir = join(bundlesDir, staged.bundle_sha256);
      for (const name of ["registry.json", "contracts.d.ts", "bundle.sig.json", "vault_refs.json", "cells", "views"]) {
        cpSync(join(stagedDir, name), join(exportDir, name), { recursive: true });
      }
      const loaded = readExportedBundleDir(exportDir, (name) => /^[A-Za-z0-9_-]+\.(?:js|sql)$/.test(name), {
        state_dir: stateDir,
        runtimeEnv: "dev",
      });
      expect(loaded.bundle_sha256).toBe(staged.bundle_sha256);
      const cellPath = join(exportDir, "cells", "order.js");
      const original = readFileSync(cellPath, "utf8");
      writeFileSync(cellPath, original.replace("= 1", "= 2"));
      expect(() => readExportedBundleDir(exportDir, () => true, { state_dir: stateDir, runtimeEnv: "dev" })).toThrow("bundle signature");
      writeFileSync(cellPath, original);
      unlinkSync(join(exportDir, "bundle.sig.json"));
      expect(existsSync(join(exportDir, "bundle.sig.json"))).toBe(false);
      expect(() => readExportedBundleDir(exportDir, () => true, { state_dir: stateDir, runtimeEnv: "dev" })).toThrow(
        "unsigned bundle rejected",
      );
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(exportDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test("signed export writes sig and vault_refs and readExported verifies roundtrip", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "capcli-bundle-export2-"));
    const exportDir = mkdtempSync(join(tmpdir(), "capcli-bundle-exported2-"));
    const stagingDir = mkdtempSync(join(tmpdir(), "capcli-verify-staging-"));
    try {
      ensureBundleSigningKey(stateDir);
      const bundlesDir = join(stateDir, "public", "bundles");
      const staged = buildBundleMetadata({
        archive: { entries: [{ path: "cells/order.ts", bytes: enc.encode("export const order = 1;\n") }] },
        bundle_dir: stagingDir,
        system_manifest: parseSystemManifest(null),
        cells: {},
        views: {
          v_signals: {
            key_col: "id",
            optional_params: [],
            fence_cols: ["id"],
            volatile_cols: [],
            secret_cols: [],
            root_only: false,
            columns: [{ name: "id", type: "string", field_class: "key" }],
            params: [],
          },
        },
        resources: {},
        external_views: {},
        cell_js_files: { "cells/order.js": enc.encode("export const order = 1;\n"), "views/v_signals.sql": enc.encode(VIEW_SQL) },
        vault_refs: [],
      });
      const signed = materializeStagedBundle(bundlesDir, staged, "dev");
      expect(typeof signed.bundle_sig_json).toBe("string");
      exportVerifyClientFiles(signed, exportDir, false);
      expect(existsSync(join(exportDir, "bundle.sig.json"))).toBe(true);
      expect(existsSync(join(exportDir, "vault_refs.json"))).toBe(true);
      const loaded = readExportedBundleDir(exportDir, (name) => /^[A-Za-z0-9_-]+\.(?:js|sql)$/.test(name), {
        state_dir: stateDir,
        runtimeEnv: "dev",
      });
      expect(loaded.bundle_sha256).toBe(staged.bundle_sha256);
      const remote = exportVerifyClientFiles(signed, "out", true);
      expect(Object.keys(remote ?? {}).sort()).toContain("out/bundle.sig.json");
      expect(Object.keys(remote ?? {}).sort()).toContain("out/vault_refs.json");
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(exportDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("exported bundle missing files", () => {
  test("deleted contracts.d.ts and registry.json name the missing file with a typed code", () => {
    for (const name of ["contracts.d.ts", "registry.json"]) {
      const stateDir = mkdtempSync(join(tmpdir(), "capcli-bundle-export-missing-"));
      const exportDir = mkdtempSync(join(tmpdir(), "capcli-bundle-exported-missing-"));
      try {
        ensureBundleSigningKey(stateDir);
        const bundlesDir = join(stateDir, "public", "bundles");
        const staged = buildBundleMetadata({
          archive: { entries: [{ path: "cells/order.ts", bytes: enc.encode("export const order = 1;\n") }] },
          bundle_dir: bundlesDir,
          system_manifest: parseSystemManifest(null),
          cells: {},
          views: {
            v_signals: {
              key_col: "id",
              optional_params: [],
              fence_cols: ["id"],
              volatile_cols: [],
              secret_cols: [],
              root_only: false,
              columns: [{ name: "id", type: "string", field_class: "key" }],
              params: [],
            },
          },
          resources: {},
          external_views: {},
          cell_js_files: { "cells/order.js": enc.encode("export const order = 1;\n"), "views/v_signals.sql": enc.encode(VIEW_SQL) },
          vault_refs: [],
        });
        materializeStagedBundle(bundlesDir, staged, "dev");
        const stagedDir = join(bundlesDir, staged.bundle_sha256);
        for (const entry of ["registry.json", "contracts.d.ts", "bundle.sig.json", "vault_refs.json", "cells", "views"]) {
          cpSync(join(stagedDir, entry), join(exportDir, entry), { recursive: true });
        }
        unlinkSync(join(exportDir, name));
        let code = "NO_ERROR";
        let remedy = "";
        try {
          readExportedBundleDir(exportDir, () => true, { state_dir: stateDir, runtimeEnv: "dev" });
        } catch (err) {
          const diagnostic = err instanceof Error ? Object.getOwnPropertyDescriptor(err, "diagnostic")?.value : undefined;
          code = String(Object.getOwnPropertyDescriptor(diagnostic ?? {}, "code")?.value ?? "RAW");
          remedy = String(Object.getOwnPropertyDescriptor(diagnostic ?? {}, "remedy")?.value ?? "");
        }
        expect(code).toBe(DiagCode.E_NEEDS_INPUT);
        expect(remedy.includes(name)).toBe(true);
        expect(remedy.includes("ENOENT")).toBe(false);
      } finally {
        rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        rmSync(exportDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  });
});

describe("bundle signing key custody", () => {
  test("signing key is created once at a native path; mode 0600 is POSIX-only", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "capcli-signing-key-"));
    try {
      const keyPath = ensureBundleSigningKey(stateDir);
      expect(keyPath).toBe(join(stateDir, "private", "keys", "bundle-signing.key"));
      expect(existsSync(keyPath)).toBe(true);
      const first = readFileSync(keyPath, "utf8");
      expect(first.length).toBeGreaterThan(0);
      expect(ensureBundleSigningKey(stateDir)).toBe(keyPath);
      expect(readFileSync(keyPath, "utf8")).toBe(first);
      if (process.platform !== "win32") expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
