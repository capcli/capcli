import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initRuntimeMeta, openEngineStore, withReadonlyViewDb } from "@capcli/engine";
import { parseSystemManifest } from "@capcli/protocol";
import { type SqliteSession, generateEd25519KeyPairSync, openSqliteDatabase } from "@capcli/runtime";
import { applyBundleCutover, assertBundleVaultSecretsResolvable } from "../src/apply.wire.js";
import { buildBundleMetadata, materializeStagedBundle } from "../src/bundle.wire.js";
import { proveViewEntryWithRefsCore } from "../src/sql-proof.core.js";

const inImmediateTxn = (store: { readonly db_path: string }, fn: (db: SqliteSession) => void): void => {
  const db = openSqliteDatabase(store.db_path, { pragmas: { busyTimeoutMs: 500 } });
  try {
    db.session.transaction(() => fn(db.session));
  } finally {
    db.close();
  }
};

const enc = new TextEncoder();
const VIEW_SQL =
  "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key ORDER BY id ASC LIMIT :limit";
const SENTINEL_ACTIVE_SHA = "d".repeat(64);
const ENV_KEYS = ["CAPCLI_BUNDLE_PUBKEY", "CAPCLI_BUNDLE_SIGNING_KEY", "CAPCLI_ALLOW_UNSIGNED_BUNDLE"] as const;

const INSTANCE_CONFIG = JSON.stringify({
  env: "dev",
  profile: "embedded",
  servers: [],
  mirror_sync: false,
  topology_mode: "standalone",
  journal_archive_mode: "disabled",
  sim: { mode: "mock" },
  endpoints: {},
  vault: { backend: "aes256gcm" },
  max_workers: 2,
});

describe("apply vault ordering", () => {
  test("unresolvable vault ref fails before active_bundle_sha or write_seq move", async () => {
    const prev = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];
    process.env["CAPCLI_ALLOW_UNSIGNED_BUNDLE"] = "1";
    const stateDir = mkdtempSync(join(tmpdir(), "capcli-apply-vault-"));
    const bundlesDir = join(stateDir, "public", "bundles");
    mkdirSync(join(stateDir, "private", "keys"), { recursive: true });
    writeFileSync(join(stateDir, "private", "keys", "bundle-signing.key"), generateEd25519KeyPairSync().privateKeyPem, { mode: 0o600 });
    writeFileSync(join(stateDir, "private", "instance.json"), INSTANCE_CONFIG);
    const store = openEngineStore(join(stateDir, "private", "state.db"), { kind: "bootstrap" });
    try {
      initRuntimeMeta(store, "inst_vault_ordering", INSTANCE_CONFIG);
      inImmediateTxn(store, (db) =>
        db.run("UPDATE runtime_meta SET active_bundle_sha = ?, write_seq = 11 WHERE id = 1", [SENTINEL_ACTIVE_SHA]),
      );
      const views = { v_signals: proveViewEntryWithRefsCore("v_signals", VIEW_SQL, {}).entry };
      const staged = buildBundleMetadata({
        archive: { entries: [{ path: "cells/order.ts", bytes: enc.encode("export {};\n") }] },
        bundle_dir: bundlesDir,
        system_manifest: parseSystemManifest(null),
        cells: {},
        views,
        resources: {},
        external_views: {},
        cell_js_files: { "cells/order.js": enc.encode("export {};\n"), "views/v_signals.sql": enc.encode(VIEW_SQL) },
        vault_refs: ["vault://missing_secret"],
      });
      materializeStagedBundle(bundlesDir, staged, "dev");

      await expect(assertBundleVaultSecretsResolvable(staged)).rejects.toThrow(/vault_check/);
      const prodErr = await assertBundleVaultSecretsResolvable(staged, undefined, "prod").catch((err: unknown) => err);
      const prodDiagnostic: unknown = typeof prodErr === "object" && prodErr !== null ? Reflect.get(prodErr, "diagnostic") : undefined;
      const prodCode: unknown =
        typeof prodDiagnostic === "object" && prodDiagnostic !== null ? Reflect.get(prodDiagnostic, "code") : undefined;
      expect(prodCode).toBe("E_MISSING_SECRET");
      const devErr = await assertBundleVaultSecretsResolvable(staged, undefined, "dev").catch((err: unknown) => err);
      const devDiagnostic: unknown = typeof devErr === "object" && devErr !== null ? Reflect.get(devErr, "diagnostic") : undefined;
      const devCode: unknown = typeof devDiagnostic === "object" && devDiagnostic !== null ? Reflect.get(devDiagnostic, "code") : undefined;
      expect(devCode).toBe("E_CONTRACT_VIOLATION");
      const checked: string[][] = [];
      await assertBundleVaultSecretsResolvable(staged, async (refs) => {
        checked.push([...refs]);
      });
      expect(checked).toEqual([["vault://missing_secret"]]);
      await expect(
        applyBundleCutover(
          store,
          staged,
          null,
          {
            env: "dev",
            principal: "human",
            root_id: "root",
            proposed_by: "human",
            state_dir: stateDir,
            bundles_dir: bundlesDir,
            snapshot_dir: join(stateDir, "private", "snapshots"),
          },
          undefined,
          {
            vault_check: async () => {
              throw new Error("missing vault secret vault://missing_secret");
            },
          },
        ),
      ).rejects.toThrow(/vault/i);

      const meta = withReadonlyViewDb(store, (db) =>
        db.get<{ readonly active_bundle_sha: string; readonly write_seq: number; readonly cutover_locked: number }>(
          "SELECT active_bundle_sha, write_seq, cutover_locked FROM runtime_meta WHERE id = 1",
        ),
      );
      expect(meta).toEqual({ active_bundle_sha: SENTINEL_ACTIVE_SHA, write_seq: 11, cutover_locked: 0 });
    } finally {
      store.close();
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      for (const key of ENV_KEYS) {
        const before = prev.get(key);
        if (before === undefined) delete process.env[key];
        else process.env[key] = before;
      }
    }
  });
});
