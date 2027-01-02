import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decodeResourceSpecCore, initRuntimeMeta, openEngineStore, readRuntimeMeta, withReadonlyViewDb } from "@capcli/engine";
import type { RegistryJson, VerifyStageName, VerifyStageResult } from "@capcli/protocol";
import {
  CapcliDomainError,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DIAGNOSTIC_CODES,
  DiagCode,
  parseSystemManifest,
} from "@capcli/protocol";
import { type SqliteSession, openSqliteDatabase } from "@capcli/runtime";
import { loadAndBundleArtifacts } from "../src/bundle.wire.js";
import { assertViewTenantIsolationCore } from "../src/verify-views.wire.js";
import type { StagedSourceTexts } from "../src/verify.types.js";
import { openVerifySnapshot } from "../src/verify.wire.js";
import { assembleVerifyReportCore } from "../src/verify.wire.js";

const inImmediateTxn = (store: { readonly db_path: string }, fn: (db: SqliteSession) => void): void => {
  const db = openSqliteDatabase(store.db_path, { pragmas: { busyTimeoutMs: 500 } });
  try {
    db.session.transaction(() => fn(db.session));
  } finally {
    db.close();
  }
};

const linkProtocolPackage = (stagingDir: string): (() => void) => {
  const target = join(import.meta.dir, "..", "..", "protocol");
  const dest = join(stagingDir, "node_modules", "@capcli", "protocol");
  mkdirSync(dirname(dest), { recursive: true });
  if (process.platform !== "win32") {
    symlinkSync(target, dest, "dir");
    return () => unlinkSync(dest);
  }
  try {
    symlinkSync(target, dest, "junction");
    return () => unlinkSync(dest);
  } catch {
    mkdirSync(dest, { recursive: true });
    for (const part of ["package.json", "src", "dist"]) {
      const partSrc = join(target, part);
      if (existsSync(partSrc)) cpSync(partSrc, join(dest, part), { recursive: true });
    }
    return () => undefined;
  }
};

const CANONICAL_STAGES: readonly VerifyStageName[] = [
  "ast_purity",
  "compile",
  "determinism",
  "resources",
  "view_proof",
  "view_isolation",
  "snapshot",
  "scenarios",
  "surface_golden",
];

const stageResult = (stage: VerifyStageName, i: number): VerifyStageResult => ({
  stage,
  ok: true,
  duration_ms: i,
  diagnostics: [],
});

const staged = {
  bundle_sha256: "ab".repeat(32),
  bundle_dir: "/tmp/bundle",
  registry: {
    bundle_sha256: "ab".repeat(32),
    limits: DEFAULT_SYSTEM_LIMITS,
    blobs: DEFAULT_SYSTEM_BLOBS,
    cells: {},
    views: {},
    resources: {},
  } satisfies RegistryJson,
  contracts_dts: "",
  cell_js_files: {},
  vault_refs: [],
};

describe("verify stage names", () => {
  test("canonical stage list has exactly 9 unique names", () => {
    expect(CANONICAL_STAGES.length).toBe(9);
    expect(new Set(CANONICAL_STAGES).size).toBe(9);
  });

  test("no legacy duplicate stage names remain", () => {
    const names: readonly string[] = CANONICAL_STAGES;
    for (const legacy of ["compile_ast", "views"]) {
      expect(names.includes(legacy)).toBeFalse();
    }
  });

  test("report assembly preserves the canonical stage order", () => {
    const report = assembleVerifyReportCore(staged, CANONICAL_STAGES.map(stageResult));
    expect(report.stages.map((s) => s.stage)).toEqual([...CANONICAL_STAGES]);
    expect(report.ok).toBeTrue();
  });

  test("failed stages flip the report verdict", () => {
    const failing = CANONICAL_STAGES.map(stageResult).map((s) => (s.stage === "compile" ? { ...s, ok: false } : s));
    expect(assembleVerifyReportCore(staged, failing).ok).toBeFalse();
  });

  test("empty DB view isolation does not emit a bogus failure diagnostic", () => {
    expect(assertViewTenantIsolationCore("empty_v", [], [])).toEqual([]);
  });

  test("DIAGNOSTIC_CODES lookup matches array values, not object keys", () => {
    expect(DIAGNOSTIC_CODES.some((c) => c === DiagCode.E_VERIFY_SCENARIO)).toBeTrue();
  });
});

describe("duplicate cell definitions", () => {
  test("verify load rejects two entrypoints declaring the same cell id, naming both paths", async () => {
    const stagingDir = mkdtempSync(join(tmpdir(), "capcli-dup-cell-"));
    let unlinkProtocol: () => void = () => undefined;
    try {
      const cellSource =
        'export default { manifest: { id: "escrow_order", doc: "escrow", schema_ver: 1, concurrency: { mode: "singleton" }, retired: false, indexes: [], state_schema: null, required_rights: [], limits: {}, messages: {}, subscribes: {} }, fixtures: [], handle: () => [] };\n';
      const entryPaths = ["cells/escrow_order/index.ts", "cells/escrow_order_copy/index.ts"].map((rel) => {
        const file_path = join(stagingDir, rel);
        mkdirSync(dirname(file_path), { recursive: true });
        writeFileSync(file_path, cellSource);
        return file_path;
      });
      unlinkProtocol = linkProtocolPackage(stagingDir);
      const sources: StagedSourceTexts = {
        system_manifest: parseSystemManifest(null),
        lib_file_locs: [],
        module_lib_file_locs: {},
        lib_sources: {},
        cell_sources: {
          escrow_order: { file_path: entryPaths[0] ?? "", source_text: cellSource },
          escrow_order_copy: { file_path: entryPaths[1] ?? "", source_text: cellSource },
        },
        cell_support_sources: [],
        resource_sources: {},
        external_view_sources: {},
        scenario_sources: {},
        views: [],
      };
      let caught: CapcliDomainError | undefined;
      try {
        await loadAndBundleArtifacts(stagingDir, sources, undefined, decodeResourceSpecCore);
      } catch (err) {
        if (err instanceof CapcliDomainError) caught = err;
      }
      expect(caught?.diagnostic.code).toBe(DiagCode.E_VERIFY_COMPILE);
      expect(caught?.diagnostic.remedy).toBe(
        "duplicate cell definition for escrow_order: cells/escrow_order/index.ts and cells/escrow_order_copy/index.ts",
      );
    } finally {
      expect(() => unlinkProtocol()).not.toThrow();
      rmSync(stagingDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe("duplicate resource definitions", () => {
  test("verify load rejects two entrypoints declaring the same resource id, naming both paths", async () => {
    const stagingDir = mkdtempSync(join(tmpdir(), "capcli-dup-resource-"));
    let unlinkProtocol: () => void = () => undefined;
    try {
      const resourceSource =
        'export default { id: "stripe", http: { base_url_ref: "endpoint://stripe", auth: { type: "bearer", vault_ref: "vault://stripe_sk" }, rate_limit: { calls_per_min: 60, calls_per_month: 1000 } }, operations: { charge: { method: "POST", path: "/charge", delivery: "idempotent", idempotency_header: "Idempotency-Key", req: { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} }, res: { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} } } }, vault_refs: ["vault://stripe_sk"] };\n';
      const entryPaths = ["resources/stripe.ts", "resources/stripe_copy.ts"].map((rel) => {
        const file_path = join(stagingDir, rel);
        mkdirSync(dirname(file_path), { recursive: true });
        writeFileSync(file_path, resourceSource);
        return file_path;
      });
      unlinkProtocol = linkProtocolPackage(stagingDir);
      const sources: StagedSourceTexts = {
        system_manifest: parseSystemManifest(null),
        lib_file_locs: [],
        module_lib_file_locs: {},
        lib_sources: {},
        cell_sources: {},
        cell_support_sources: [],
        resource_sources: {
          stripe: { file_path: entryPaths[0] ?? "", source_text: resourceSource },
          stripe_copy: { file_path: entryPaths[1] ?? "", source_text: resourceSource },
        },
        external_view_sources: {},
        scenario_sources: {},
        views: [],
      };
      let caught: CapcliDomainError | undefined;
      try {
        await loadAndBundleArtifacts(stagingDir, sources, undefined, decodeResourceSpecCore);
      } catch (err) {
        if (err instanceof CapcliDomainError) caught = err;
      }
      expect(caught?.diagnostic.code).toBe(DiagCode.E_VERIFY_COMPILE);
      expect(caught?.diagnostic.remedy).toBe("duplicate resource definition for stripe: resources/stripe.ts and resources/stripe_copy.ts");
    } finally {
      expect(() => unlinkProtocol()).not.toThrow();
      rmSync(stagingDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

const SNAPSHOT_CONFIG = JSON.stringify({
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
});

describe("verify snapshot live copy", () => {
  test("zero cells/signals/bundles skips the VACUUM INTO live copy and seeds a fresh snapshot store", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-verify-snap-empty-"));
    const stagingDir = join(dir, "staging");
    mkdirSync(stagingDir, { recursive: true });
    const store = openEngineStore(join(dir, "private", "capcli.db"), { kind: "bootstrap" });
    try {
      initRuntimeMeta(store, "inst_snap_empty", SNAPSHOT_CONFIG);
      const snap = openVerifySnapshot(store, stagingDir, 1_700_000_000_000);
      try {
        expect(snap.live_copy).toBeFalse();
        expect(snap.snap_path).toBe(join(stagingDir, "verify-snapshot.db"));
        expect(readdirSync(stagingDir).filter((name) => name.startsWith("snap_"))).toEqual([]);
        const meta = readRuntimeMeta(snap.snap_store);
        expect(meta.instance_id).toBe("inst_snap_empty");
        expect(meta.instance_config_json).toBe(SNAPSHOT_CONFIG);
        expect(meta.active_bundle_sha).toBeNull();
      } finally {
        snap.snap_store.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("non-empty live DB keeps the full VACUUM INTO copy with live rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-verify-snap-full-"));
    const stagingDir = join(dir, "staging");
    mkdirSync(stagingDir, { recursive: true });
    const store = openEngineStore(join(dir, "private", "capcli.db"), { kind: "bootstrap" });
    try {
      initRuntimeMeta(store, "inst_snap_full", SNAPSHOT_CONFIG);
      inImmediateTxn(store, (db) =>
        db.run(
          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, last_ts) VALUES ('order', 'tenant', '_singleton', 1, 1, 'clean', '{\"total\":7}', 'active', 1000)",
        ),
      );
      const snap = openVerifySnapshot(store, stagingDir, 1_700_000_000_000);
      try {
        expect(snap.live_copy).toBeTrue();
        expect(existsSync(snap.snap_path)).toBeTrue();
        expect(readdirSync(stagingDir).filter((name) => name.startsWith("snap_") && name.endsWith(".db"))).toHaveLength(1);
        const copied = withReadonlyViewDb(snap.snap_store, (db) =>
          db.get<{ readonly json_state: string }>("SELECT json_state FROM cells WHERE cell_type = 'order'"),
        );
        expect(copied?.json_state).toBe('{"total":7}');
      } finally {
        snap.snap_store.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("signal-only and bundle-only live DBs keep the full copy", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-verify-snap-signal-"));
    const stagingDir = join(dir, "staging");
    mkdirSync(stagingDir, { recursive: true });
    const store = openEngineStore(join(dir, "private", "capcli.db"), { kind: "bootstrap" });
    try {
      initRuntimeMeta(store, "inst_snap_signal", SNAPSHOT_CONFIG);
      inImmediateTxn(store, (db) =>
        db.run(
          "INSERT INTO signals (id, target, payload_ref, permit_id, root_id, scope_key, corr_id, deliver_at, idempotency_key, priority, schema_ver, taint, attempts, status) VALUES ('sig_snap', 'order.create', '{}', 'perm_x', 'perm_x', 'tenant', 'corr_snap', 1000, 'idem_snap', 'WORK', 1, 'clean', 0, 'queued')",
        ),
      );
      const signalSnap = openVerifySnapshot(store, stagingDir, 1_700_000_000_000);
      try {
        expect(signalSnap.live_copy).toBeTrue();
      } finally {
        signalSnap.snap_store.close();
      }
      inImmediateTxn(store, (db) => {
        db.run("DELETE FROM signals WHERE id = 'sig_snap'");
        db.run(
          "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, '{}', '', X'', 1000)",
          ["a".repeat(64)],
        );
      });
      const bundleSnap = openVerifySnapshot(store, stagingDir, 1_700_000_000_001);
      try {
        expect(bundleSnap.live_copy).toBeTrue();
      } finally {
        bundleSnap.snap_store.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
