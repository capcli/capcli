import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeResourceSpecCore, initRuntimeMeta, openEngineStore } from "@capcli/engine";
import {
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type RegistryCellEntry,
  type RegistryJson,
  type SchemaNode,
  canonicalizeJcs,
  createCapcliError,
  utf8Bytes,
} from "@capcli/protocol";
import { type SqliteSession, generateEd25519KeyPairSync, openSqliteDatabase } from "@capcli/runtime";
import { applyBundleCutover, assertBundleVaultSecretsResolvable, resolveQueuedApply } from "../src/apply.wire.js";
import { insertPendingApply, listPendingApplies } from "../src/apply.wire.js";
import { collectPendingUpcasts } from "../src/apply.wire.js";
import { localBundleSigningKeyPath, readBundleTrustEnv } from "../src/bundle-trust.wire.js";
import {
  materializeBundleDir,
  promotePublicSdkContracts,
  readBundleDirFiles,
  readBundleSigText,
  readStagedBundleDir,
  stateDirFromBundlesDir,
  writeContractsDts,
} from "../src/bundle.wire.js";
import {
  buildBundleMetadata,
  bundleArtifactsWithSig,
  loadStagedBundle,
  materializeStagedBundle,
  signStagedBundle,
  stageArchiveToDir,
  verifyAndSignBundle,
  verifyHydratedBundleDir,
  verifyStagedBundleSignature,
} from "../src/bundle.wire.js";
import { bundleCellWorkers, loadStagedExports, runScenarioBundle } from "../src/bundler.wire.js";
import {
  buildCellModulesCore,
  entryPathsForCore,
  parseLoadedCellsCore,
  parseLoadedExternalViewsCore,
  parseLoadedResourcesCore,
} from "../src/bundler.wire.js";
import { syncOpenApiResource } from "../src/openapi.wire.js";
import { createScenarioHarness } from "../src/scenario.wire.js";
import {
  cleanupStagingDir,
  collectTypecheckSupportFiles,
  readDirectoryTsFiles,
  readStagedSourceTexts,
  resolveInstalledPkgRoot,
  resolveRepoPackagesDir,
} from "../src/staging.wire.js";
import type { ScenarioHarnessArtifacts, SignedStagedBundle } from "../src/verify.types.js";

const inImmediateTxn = (store: { readonly dbPath: string }, fn: (db: SqliteSession) => void): void => {
  const db = openSqliteDatabase(store.dbPath, { pragmas: { busyTimeoutMs: 500 } });
  try {
    db.session.transaction(() => fn(db.session));
  } finally {
    db.close();
  }
};

const roots: string[] = [];
const priorAllowUnsigned = process.env["CAPCLI_ALLOW_UNSIGNED_BUNDLE"];
beforeAll(() => {
  process.env["CAPCLI_ALLOW_UNSIGNED_BUNDLE"] = "1";
});
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-govcov-"));
  roots.push(dir);
  mkdirSync(join(dir, "private", "keys"), { recursive: true });
  writeFileSync(join(dir, "private", "keys", "bundle-signing.key"), generateEd25519KeyPairSync().privateKeyPem, { mode: 0o600 });
  return dir;
};
afterAll(() => {
  if (priorAllowUnsigned === undefined) Reflect.deleteProperty(process.env, "CAPCLI_ALLOW_UNSIGNED_BUNDLE");
  else process.env["CAPCLI_ALLOW_UNSIGNED_BUNDLE"] = priorAllowUnsigned;
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const CONFIG = JSON.stringify({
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

const objSchema: SchemaNode = {
  kind: "object",
  properties: { total: { kind: "primitive", primitive: "number", meta: {} }, status: { kind: "primitive", primitive: "string", meta: {} } },
  required: [],
  additional_properties: false,
  meta: {},
};

const cellEntry = (schemaVer = 1): RegistryCellEntry => ({
  doc: "order cell",
  schema_ver: schemaVer,
  concurrency: { mode: "singleton" },
  required_rights: ["io:probe.echo"],
  indexes: [],
  refs: [],
  outbound_edges: [],
  transitions: { create: [["init", "open"]] },
  state_schema: objSchema,
  messages: { create: { schema: objSchema, require_clean: false }, io: { schema: objSchema, require_clean: false } },
  subscribes: {},
  fixtures: [],
});

const registry = (sha: string, schemaVer = 1): RegistryJson => ({
  bundle_sha256: sha,
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: DEFAULT_SYSTEM_BLOBS,
  cells: { order: cellEntry(schemaVer) },
  views: {},
  resources: {
    probe: {
      id: "probe",
      http: {
        base_url_ref: "endpoint://probe_api",
        auth: { type: "bearer", vault_ref: "vault://probe/key" },
        rate_limit: { calls_per_min: 600, calls_per_month: 10000 },
      },
      operations: {
        echo: { method: "POST", path: "/echo", req: objSchema, res: objSchema, delivery: "idempotent", sim_mock: { total: 1 } },
      },
      vault_refs: [],
      webhook: {
        signature_header: "x-signature",
        scheme: "hmac_sha256",
        vault_ref: "vault://probe/key",
        tolerance_seconds: 300,
        target: "order.create",
        scope_key: "tenant",
      },
    },
  },
});

const WORKER_JS = `
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
if (input.kind === "state" || input.kind === "signal") {
  process.stdout.write(JSON.stringify({ value: { ...input.value, total: (input.value?.total ?? 0) + 100, status: "open" } }));
} else if (input.message === "io") {
  process.stdout.write(JSON.stringify({ effects: [{ kind: "Io", resource_id: "probe", op: "echo", request: { total: 1 }, reply_to: "order.create" }], logs: [] }));
} else {
  process.stdout.write(JSON.stringify({ effects: [{ kind: "Mutate", mode: "set", next_state: { total: (input.state?.total ?? 0) + 1, status: "open" } }], logs: ["ok"] }));
}
`;

const makeStaged = (stateDir: string, sha: string, schemaVer = 1): SignedStagedBundle => {
  const bundleDir = join(stateDir, "private", "bundles", sha);
  mkdirSync(join(bundleDir, "cells"), { recursive: true });
  writeFileSync(join(bundleDir, "cells", "order.js"), WORKER_JS);
  return {
    bundle_sha256: sha,
    bundle_dir: bundleDir,
    registry: registry(sha, schemaVer),
    contracts_dts: "export {};\n",
    cell_js_files: { "cells/order.js": utf8Bytes(WORKER_JS) },
    vault_refs: [],
  };
};

const makeStore = (stateDir: string) => {
  const store = openEngineStore(join(stateDir, "private", "capcli.db"), { kind: "bootstrap" });
  initRuntimeMeta(store, "inst_gov", CONFIG);
  return store;
};

describe("staging and bundle fs", () => {
  test("stage archive, read sources, cleanup, pkg roots", () => {
    const archive = {
      entries: [
        { path: "cells/order.ts", bytes: utf8Bytes("export default {};") },
        { path: "system.manifest.json", bytes: utf8Bytes("{}") },
      ],
    };
    const stagingDir = stageArchiveToDir(archive);
    try {
      expect(existsSync(join(stagingDir, "cells", "order.ts"))).toBe(true);
      expect(readDirectoryTsFiles(join(stagingDir, "cells"))).toEqual({ "order.ts": "export default {};" });
      const sources = readStagedSourceTexts(stagingDir);
      expect(sources.systemManifest.capcli_version).toBe("1.0.0");
      expect(Object.keys(collectTypecheckSupportFiles(stagingDir, sources)).length).toBeGreaterThan(0);
    } finally {
      cleanupStagingDir(stagingDir);
    }
    expect(resolveInstalledPkgRoot("@capcli/sdk")).not.toBeNull();
    expect(resolveInstalledPkgRoot("capcli-missing-pkg-xyz")).toBeNull();
    expect(resolveRepoPackagesDir()).toContain("packages");
  });
  test("materialize/read/promote/trust/env/sig", () => {
    const stateDir = makeDir();
    const bundlesDir = join(stateDir, "private", "bundles");
    const sha = "a".repeat(64);
    const staged = makeStaged(stateDir, sha);
    materializeBundleDir(bundlesDir, staged);
    materializeBundleDir(bundlesDir, staged);
    const read = readStagedBundleDir(bundlesDir, sha);
    expect(read.contractsDts).toContain("export");
    expect(readBundleDirFiles(join(bundlesDir, sha))["registry.json"]?.byteLength).toBeGreaterThan(0);
    promotePublicSdkContracts(bundlesDir, "export type X = 1;\n");
    writeContractsDts(join(stateDir, "contracts.d.ts"), "export {};\n");
    expect(readBundleTrustEnv()).toMatchObject({ allowUnsigned: true });
    expect(localBundleSigningKeyPath(stateDir)).toContain("bundle-signing.key");
    expect(stateDirFromBundlesDir(bundlesDir)).toBe(stateDir);
    expect(readBundleSigText(join(bundlesDir, sha))).toBeNull();
    const loaded = loadStagedBundle(bundlesDir, sha, "dev");
    expect(loaded.bundle_sha256).toBe(sha);
    const materialized = materializeStagedBundle(bundlesDir, staged, "dev");
    expect(materialized.bundle_dir).toBe(join(bundlesDir, sha));
    expect(bundleArtifactsWithSig(staged)["registry.json"]?.byteLength).toBeGreaterThan(0);
    verifyHydratedBundleDir(bundlesDir, sha, canonicalizeJcs(staged.registry), staged.contracts_dts, staged.vault_refs, "dev");
  });
  test("sign, verify signature, metadata, reprove", () => {
    const stateDir = makeDir();
    const sha = "b".repeat(64);
    const staged = makeStaged(stateDir, sha);
    const sig = signStagedBundle(stateDir, staged, "dev");
    expect(typeof sig).toBe("string");
    const signed = { ...staged, bundle_sig_json: sig };
    expect(verifyStagedBundleSignature(signed, stateDir, "dev").unsigned).toBe(false);
    expect(typeof buildBundleMetadata).toBe("function");
    const reproved = verifyAndSignBundle(
      staged,
      {
        principal: "human",
        root_id: "root",
        proposed_by: "test",
        state_dir: stateDir,
        bundles_dir: join(stateDir, "private", "bundles"),
        snapshot_dir: join(stateDir, "private", "snapshots"),
      },
      "dev",
    );
    expect(reproved.bundle_sha256).toBe(sha);
  });
});

describe("apply cutover and queued apply", () => {
  test("stage-only, resolve reject, apply, resolve approve", async () => {
    const stateDir = makeDir();
    const bundlesDir = join(stateDir, "private", "bundles");
    const snapshotDir = join(stateDir, "private", "snapshots");
    const store = makeStore(stateDir);
    try {
      const sha1 = "c".repeat(64);
      const staged1 = makeStaged(stateDir, sha1);
      const options = {
        env: "dev" as const,
        principal: "human" as const,
        root_id: "root",
        proposed_by: "test",
        state_dir: stateDir,
        bundles_dir: bundlesDir,
        snapshot_dir: snapshotDir,
      };
      await assertBundleVaultSecretsResolvable(staged1);
      const stagedResult = await applyBundleCutover(store, staged1, null, { ...options, stage: true });
      expect(stagedResult.outcome).toBe("staged");
      expect(stagedResult.pending_id).toMatch(/_root_dev$/);
      await expect(
        resolveQueuedApply({
          store,
          pending_id: stagedResult.pending_id ?? "",
          action: "reject",
          principal: "agent",
          state_dir: stateDir,
          bundles_dir: bundlesDir,
          snapshot_dir: snapshotDir,
        }),
      ).rejects.toThrow("human");
      const rejected = await resolveQueuedApply({
        store,
        pending_id: stagedResult.pending_id ?? "",
        action: "reject",
        principal: "human",
        state_dir: stateDir,
        bundles_dir: bundlesDir,
        snapshot_dir: snapshotDir,
      });
      expect(rejected.outcome).toBe("rejected");
      await expect(
        resolveQueuedApply({
          store,
          pending_id: "missing",
          action: "reject",
          principal: "human",
          state_dir: stateDir,
          bundles_dir: bundlesDir,
          snapshot_dir: snapshotDir,
        }),
      ).rejects.toThrow("not found");
      const applied = await applyBundleCutover(store, staged1, null, options);
      expect(applied.outcome).toBe("applied");
      const sha2 = "d".repeat(64);
      const staged2 = makeStaged(stateDir, sha2, 2);
      const pending2 = await applyBundleCutover(store, staged2, registry(sha1), { ...options, stage: true, base_bundle_sha: sha1 });
      expect(pending2.outcome).toBe("staged");
      const approved = await resolveQueuedApply({
        store,
        pending_id: pending2.pending_id ?? "",
        action: "approve",
        principal: "human",
        state_dir: stateDir,
        bundles_dir: bundlesDir,
        snapshot_dir: snapshotDir,
      });
      expect(approved.outcome).toBe("applied");
    } finally {
      store.close();
    }
  });

  test("stage and reject under mirror_sync without a mirror binding fence unleased, pending row untouched", async () => {
    const mirrorConfig = CONFIG.replace('"mirror_sync":false', '"mirror_sync":true');
    const stageDir = makeDir();
    const stageStore = openEngineStore(join(stageDir, "private", "capcli.db"), { kind: "bootstrap" });
    try {
      initRuntimeMeta(stageStore, "inst_gov_mirror_stage", mirrorConfig);
      const staged = makeStaged(stageDir, "9".repeat(64));
      await expect(
        applyBundleCutover(stageStore, staged, null, {
          env: "dev",
          principal: "human",
          root_id: "root",
          proposed_by: "test",
          state_dir: stageDir,
          bundles_dir: join(stageDir, "private", "bundles"),
          snapshot_dir: join(stageDir, "private", "snapshots"),
          stage: true,
        }),
      ).rejects.toThrow(/mirror_sync is on but no mirror binding/);
      expect(listPendingApplies(stageStore)).toEqual([]);
    } finally {
      stageStore.close();
    }

    const rejectDir = makeDir();
    const rejectStore = makeStore(rejectDir);
    try {
      insertPendingApply(
        rejectStore,
        {
          id: "pending_mirror",
          root_id: "root",
          bundle_sha256: "8".repeat(64),
          base_bundle_sha: null,
          env: "dev",
          change_class: "additive_surface",
          proposed_by: "test",
          created_at: 1,
          status: "pending",
        },
        1,
      );
      inImmediateTxn(rejectStore, (db) => db.run("UPDATE runtime_meta SET instance_config_json = ? WHERE id = 1", [mirrorConfig]));
      await expect(
        resolveQueuedApply({
          store: rejectStore,
          pending_id: "pending_mirror",
          action: "reject",
          principal: "human",
          state_dir: rejectDir,
          bundles_dir: join(rejectDir, "private", "bundles"),
          snapshot_dir: join(rejectDir, "private", "snapshots"),
        }),
      ).rejects.toThrow(/mirror_sync is on but no mirror binding/);
      const rows = listPendingApplies(rejectStore);
      expect(rows.map((row) => row.status)).toEqual(["pending"]);
    } finally {
      rejectStore.close();
    }
  });
});

describe("scenario harness and upcast", () => {
  test("harness emit/drain/mock/fault/reconcile/assert/query", async () => {
    const stateDir = makeDir();
    const sha = "e".repeat(64);
    const staged = makeStaged(stateDir, sha);
    const store = makeStore(stateDir);
    try {
      inImmediateTxn(store, (db) => {
        db.run(
          "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', 1000)",
          [sha, canonicalizeJcs(staged.registry)],
        );
        db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [sha]);
      });
      const artifacts: ScenarioHarnessArtifacts = {
        systemManifest: { capcli_version: "1.0.0", limits: DEFAULT_SYSTEM_LIMITS, blobs: DEFAULT_SYSTEM_BLOBS },
        registryCells: staged.registry.cells,
        views: {},
        resources: staged.registry.resources,
        externalViews: {},
        resourceOwners: {},
        cellManifests: {
          order: {
            id: "order",
            retired: false,
            doc: "order",
            schema_ver: 1,
            concurrency: { mode: "singleton" },
            required_rights: ["io:probe.echo"],
            indexes: [],
            limits: {},
            state_schema: objSchema,
            messages: cellEntry().messages,
            subscribes: {},
          },
        },
      };
      const harness = createScenarioHarness(store, staged.bundle_dir, artifacts, "tenant", 100_000);
      expect(harness.nowMs()).toBe(100_000);
      await harness.emit("order.create", { total: 1 });
      await harness.drain();
      harness.assertCell("order", "_singleton", (state) => state?.["total"] === 1);
      harness.mockIo("probe", "echo", { total: 9 });
      await harness.emit("order.io", {});
      await harness.drain();
      harness.mockIoSequence("probe", "echo", [
        { status: 503, headers: { "retry-after": "1" } },
        { status: 200, body: { total: 2 } },
      ]);
      await harness.emit("order.io", {});
      await harness.drain();
      harness.advanceClockMs(5000);
      await harness.drain();
      harness.mockIoFault("probe", "echo", { kind: "timeout_post_egress" });
      await harness.emit("order.io", {});
      await harness.drain();
      harness.reconcileIo("probe", "echo", "ok", { total: 3 });
      await harness.drain();
      harness.assert(true, "ok");
      expect(() => harness.assert(false, "bad")).toThrow("bad");
      await harness.assertDenied(() => {
        throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "denied", culprit: "caller" });
      }, DiagCode.E_PERMISSION_DENIED);
      expect(() => harness.query("missing.view", {})).toThrow();
      harness.asScope("other", (scope) => {
        expect(() => scope.query("missing.view", {})).toThrow();
      });
      await harness.emitUntrusted("order.create", { total: 1 });
      await harness.injectWebhook("probe", { total: 1 });
      await harness.drain();
      await expect(harness.emit("order.missing", {})).rejects.toThrow("unknown scenario target");
    } finally {
      store.close();
    }
  });
  test("collectPendingUpcasts cell and signal", async () => {
    const stateDir = makeDir();
    const sha = "f".repeat(64);
    const staged = makeStaged(stateDir, sha, 2);
    const store = makeStore(stateDir);
    try {
      inImmediateTxn(store, (db) => {
        db.run(
          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, last_ts) VALUES ('order', 'tenant', '_singleton', 1, 1, 'clean', '{\"total\":1}', 'active', 1000)",
        );
        db.run(
          `INSERT INTO signals (id, target, payload_ref, permit_id, root_id, scope_key, corr_id, deliver_at, idempotency_key, priority, schema_ver, taint, attempts, status)
           VALUES ('sig_up', 'order.create', '{"total":2}', 'perm_x', 'perm_x', 'tenant', 'corr_up', 1000, 'idem_up', 'WORK', 1, 'clean', 0, 'queued')`,
        );
      });
      const upgrades = await collectPendingUpcasts(store, staged.bundle_dir, staged.registry, 10_000);
      expect(upgrades.cell_upgrades.length).toBe(1);
      expect(upgrades.signal_upgrades.length).toBe(1);
      expect(upgrades.cell_upgrades[0]?.next_json_state).toContain("101");
    } finally {
      store.close();
    }
  });
});

describe("openapi sync", () => {
  test("sync local spec", () => {
    const spec = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "Probe", version: "1" },
      servers: [{ url: "http://127.0.0.1:8080" }],
      paths: {
        "/echo": {
          post: {
            operationId: "echo",
            requestBody: { content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } } } } } },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const result = syncOpenApiResource({ resource_id: "probe", source: "local", ops: ["echo"], fetch_remote: false }, spec);
    expect(result.ops.length).toBe(1);
    expect(result.generated_ts).toContain("probe");
  });
});

describe("bundler wire and loaded cells", () => {
  const cellSource = `export default {
  manifest: {
    id: "order", doc: "order cell", schema_ver: 1,
    concurrency: { mode: "singleton" }, retired: false, required_rights: [], indexes: [], limits: {},
    state_schema: { kind: "object", properties: { total: { kind: "primitive", primitive: "number", meta: {} } }, required: [], additional_properties: false, meta: {} },
    messages: { create: { schema: { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} }, require_clean: false } },
    subscribes: {},
  },
  handle: () => ({ effects: [], logs: [] }),
  fixtures: [],
};
`;
  const resourceSource = `export default {
  id: "probe",
  http: { base_url_ref: "endpoint://probe_api", auth: { type: "bearer", vault_ref: "vault://probe/key" }, rate_limit: { calls_per_min: 60, calls_per_month: 1000 } },
  operations: { echo: { method: "POST", path: "/echo", delivery: "idempotent", idempotency_header: "Idempotency-Key", req: { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} }, res: { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} } } },
  vault_refs: ["vault://probe/key"],
};
`;
  test("load staged exports, bundle workers, scenario bundle, loaded parsers", async () => {
    const stagingDir = stageArchiveToDir({
      entries: [
        { path: "cells/order.ts", bytes: utf8Bytes(cellSource) },
        { path: "resources/probe.ts", bytes: utf8Bytes(resourceSource) },
        {
          path: "scenarios/basic.ts",
          bytes: utf8Bytes('export default { id: "basic", scope_key: "tenant", run: (t) => { t.assert(true, "ok"); } };\n'),
        },
      ],
    });
    try {
      const cellPath = join(stagingDir, "cells", "order.ts");
      const loaded = await loadStagedExports(
        stagingDir,
        [cellPath, join(stagingDir, "cells", "missing.ts")],
        [join(stagingDir, "resources", "probe.ts")],
        [],
      );
      expect(loaded.rawCells.length).toBe(1);
      expect(loaded.rawResources.length).toBe(1);
      expect(Object.keys(loaded.errors).length).toBe(1);
      const cells = parseLoadedCellsCore(loaded.rawCells, (p) => p);
      expect(cells["order"]?.manifest.id).toBe("order");
      expect(() => parseLoadedCellsCore([...loaded.rawCells, ...loaded.rawCells], (p) => p)).toThrow("duplicate cell");
      expect(() => parseLoadedCellsCore([{ bad: true }], (p) => p)).toThrow("invalid staged cell");
      const resources = parseLoadedResourcesCore(loaded.rawResources, (p) => p, decodeResourceSpecCore);
      expect(resources.resources["probe"]?.id).toBe("probe");
      expect(() => parseLoadedResourcesCore([...loaded.rawResources, ...loaded.rawResources], (p) => p, decodeResourceSpecCore)).toThrow(
        "duplicate resource",
      );
      expect(() => parseLoadedResourcesCore([{ spec: {}, file_path: "x.ts" }], (p) => p, decodeResourceSpecCore)).toThrow(
        "invalid staged resource",
      );
      expect(parseLoadedExternalViewsCore([], (p) => p).externalViews).toEqual({});
      expect(entryPathsForCore(cells, undefined)).toEqual({ order: cellPath });
      expect(entryPathsForCore(cells, new Set(["other"]))).toEqual({});
      const bundled = bundleCellWorkers(stagingDir, { order: cellPath });
      expect(bundled["order"]?.byteLength).toBeGreaterThan(0);
      const modules = buildCellModulesCore(cells, undefined, new Map([[cellPath, cellSource]]), bundled);
      expect(modules.registryCells["order"]?.doc).toBe("order cell");
      expect(modules.cellModules["order"]?.workerJsBytes.byteLength).toBeGreaterThan(0);
      const snapDir = makeDir();
      const snapStore = makeStore(snapDir);
      snapStore.close();
      const outcomes = await runScenarioBundle({
        stagingDir,
        bundleDir: stagingDir,
        snapPath: join(snapDir, "private", "capcli.db"),
        scenarioFiles: [{ file_path: join(stagingDir, "scenarios", "basic.ts") }],
        harnessArtifacts: {
          systemManifest: { capcli_version: "1.0.0", limits: DEFAULT_SYSTEM_LIMITS, blobs: DEFAULT_SYSTEM_BLOBS },
          registryCells: {},
          views: {},
          resources: {},
          externalViews: {},
          resourceOwners: {},
          cellManifests: {},
        },
        startMs: 100_000,
      });
      expect(outcomes[0]?.ok).toBe(true);
      expect(
        await runScenarioBundle({
          stagingDir,
          bundleDir: stagingDir,
          snapPath: join(snapDir, "private", "capcli.db"),
          scenarioFiles: [],
          harnessArtifacts: {
            systemManifest: { capcli_version: "1.0.0", limits: DEFAULT_SYSTEM_LIMITS, blobs: DEFAULT_SYSTEM_BLOBS },
            registryCells: {},
            views: {},
            resources: {},
            externalViews: {},
            resourceOwners: {},
            cellManifests: {},
          },
          startMs: 0,
        }),
      ).toEqual([]);
    } finally {
      cleanupStagingDir(stagingDir);
    }
  });
});
