import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type ServerSupervisor,
  computeModuleDigestCore,
  grantPermit,
  initRuntimeMeta,
  openEngineStore,
  readActiveRegistry,
  readCellJsonState,
  runDispatchTick,
  withReadonlyViewDb,
} from "@capcli/engine";
import { applyBundleCutover, verifySystemArchive } from "@capcli/governance";
import {
  CapcliDomainError,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type SourceArchive,
  type StagedBundleArtifact,
  type VerifyReport,
  estimateTokenCountCore,
  utf8Bytes,
} from "@capcli/protocol";
import { type SqliteSession, generateEd25519KeyPairSync, openSqliteDatabase } from "@capcli/runtime";
import { executeViewQuery } from "@capcli/sql-view-server";
import { SKILL_MD_CARD } from "../src/assets.wire.js";
import { engineOptionsFor } from "../src/bus.wire.js";
import { runDataVerb } from "../src/data.wire.js";
import { runEmitVerb } from "../src/emit.wire.js";
import { runPermitVerb } from "../src/permit.wire.js";
import { assertExternalViewQueryableCore } from "../src/policy.core.js";
import { runStatusVerb } from "../src/projection.wire.js";
import type { SurfaceContext } from "../src/surface.types.js";

const inImmediateTxn = (store: { readonly db_path: string }, fn: (db: SqliteSession) => void): void => {
  const db = openSqliteDatabase(store.db_path, { pragmas: { busyTimeoutMs: 500 } });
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
afterAll(() => {
  if (priorAllowUnsigned === undefined) Reflect.deleteProperty(process.env, "CAPCLI_ALLOW_UNSIGNED_BUNDLE");
  else process.env["CAPCLI_ALLOW_UNSIGNED_BUNDLE"] = priorAllowUnsigned;
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const INSTANCE = JSON.stringify({
  env: "sim",
  profile: "embedded",
  servers: [
    {
      id: "kb__graph",
      kind: "view",
      bin: "private/extensions/kb__graph/entry.js",
      bin_sha256: "d".repeat(64),
      data_dir: "private/servers/kb__graph",
      read_after_write: true,
      max_restart_attempts: 1,
    },
  ],
  mirror_sync: false,
  topology_mode: "standalone",
  journal_archive_mode: "disabled",
  sim: { mode: "mock" },
  endpoints: {},
  vault: { backend: "plaintext" },
  max_workers: 2,
});

const viewSql = (cellType: string): string =>
  `SELECT partition_key, scope_key, status FROM cells WHERE cell_type = '${cellType}' AND deleted_at IS NULL AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit\n`;

const simpleCell = (id: string, msg: string): string =>
  `import { cell, s } from "@capcli/sdk";\nexport default cell("${id}").doc("${id} cell").partitioned("id").state(s.object({ id: s.string(), status: s.enum(["open"]) })).messages({ ${msg}: { schema: s.object({ id: s.string() }), require_clean: true, transitions: [["null", "open"], ["open", "open"]] } }).handlers({ ${msg}: ({ ctx, payload }) => [ctx.mutate({ id: payload.id, status: "open" })] }).fixtures((f) => [f.turn({ name: "${msg}", golden: true, state: null, message: "${msg}", payload: { id: "x1" }, expect_effects: [{ kind: "Mutate" }] })]).build();\n`;

const resourceSource = (id: string, webhook = ""): string =>
  `import { resource, s } from "@capcli/sdk";\nexport default resource("${id}").http({ base_url_ref: "endpoint://${id}_base", auth: { type: "bearer", vault_ref: "vault://${id}_key" }, rate_limit: { calls_per_min: 60, calls_per_month: 1000 } }).operations({ echo: { method: "POST", path: "/echo", delivery: "idempotent", idempotency_header: "Idempotency-Key", req: s.object({ id: s.string() }), res: s.object({ id: s.string() }), sim_mock: { id: "sim" } } })${webhook}.build();\n`;

const externalSource = (view: string): string =>
  `import { externalView, int, s } from "@capcli/sdk";\nexport default externalView("kb__graph", "${view}").doc("kb graph ${view}").taint_policy("aggregate").params(s.object({ root: s.string() })).row(s.object({ id: s.string(), depth: s.int() })).sim_mock([{ id: "n2", depth: int(1) }]).build();\n`;

const kbNodeSource = (bumped: boolean, goldenId: string): string =>
  `import { cell, s } from "@capcli/sdk";\nimport { kbNote } from "../lib/helper.core.js";\nexport default cell("kb__node").doc("kb node").partitioned("id").state(s.object({ id: s.string(), status: s.enum(["open"]), note: s.string() })).rights(["emit:kb__secret.record", "emit:kb__secret.purge", "view:kb__secrets"${bumped ? ', "emit:wf__run.start"' : ""}]).messages({ create: { schema: s.object({ id: s.string() }), require_clean: false, prefetch: { secrets: ["kb__secrets", {}] }, transitions: [["null", "open"], ["open", "open"]] }, purge: { schema: s.object({ id: s.string() }), require_clean: true } }).handlers({ create: ({ ctx, payload, views }) => [ctx.mutate({ id: payload.id, status: "open", note: kbNote + ":" + String(views.secrets.items.length) }), ctx.send("kb__secret.record", { id: payload.id })${bumped ? ', ctx.send("wf__run.start", { id: payload.id })' : ""}], purge: ({ ctx, payload }) => [ctx.send("kb__secret.purge", { id: payload.id }), ctx.delete()] }).fixtures((f) => [f.turn({ name: "create", golden: true, state: null, message: "create", payload: { id: "${goldenId}" }, prefetched: { secrets: { items: [] } }, expect_effects: [{ kind: "Mutate" }, { kind: "Send" }${bumped ? ', { kind: "Send" }' : ""}] })]).build();\n`;

const kbSecretSource =
  'import { cell, s } from "@capcli/sdk";\nexport default cell("kb__secret").doc("kb secret").partitioned("id").state(s.object({ id: s.string(), status: s.enum(["open"]) })).messages({ record: { schema: s.object({ id: s.string() }), require_clean: false, transitions: [["null", "open"], ["open", "open"]] }, purge: { schema: s.object({ id: s.string() }), require_clean: false } }).subscribes({ "topic.kb__events": { schema: s.object({ id: s.string() }), require_clean: false, transitions: [["null", "open"], ["open", "open"]], handle: ({ ctx, payload }) => [ctx.mutate({ id: payload.id, status: "open" })] } }).handlers({ record: ({ ctx, payload }) => [ctx.mutate({ id: payload.id, status: "open" })], purge: ({ ctx }) => [ctx.delete()] }).fixtures((f) => [f.turn({ name: "record", golden: true, state: null, message: "record", payload: { id: "s1" }, expect_effects: [{ kind: "Mutate" }] })]).build();\n';

interface FixtureOpts {
  readonly kbNote: string;
  readonly kbBumped: boolean;
  readonly kbGoldenId: string;
  readonly kbExtraResource: boolean;
  readonly includeKb: boolean;
}

const fixtureFiles = (opts: FixtureOpts): Readonly<Record<string, string>> => ({
  "cells/app.ts": simpleCell("app", "create"),
  "scenarios/app_basic.ts": opts.includeKb
    ? 'import { scenario } from "@capcli/sdk";\nexport default scenario("app_basic").scope("tenant_a").run(async (t) => { await t.emit("kb__node.create", { id: "n1" }); await t.emit("wf__run.start", { id: "w1" }); await t.drain(); });\n'
    : 'import { scenario } from "@capcli/sdk";\nexport default scenario("app_basic").scope("tenant_a").run(async (t) => { await t.emit("wf__run.start", { id: "w1" }); await t.drain(); });\n',
  "modules/wf/cells/wf__run.ts": simpleCell("wf__run", "start"),
  "modules/wf/cells/wf__hidden.ts": simpleCell("wf__hidden", "start")
    .replace("status: s.enum", "note: s.string(), status: s.enum")
    .replace('status: "open" })]', 'note: "wf", status: "open" })]'),
  "modules/wf/views/wf__runs.sql": viewSql("wf__run"),
  ...(opts.includeKb
    ? {
        "modules/kb/lib/helper.core.ts": `export const kbNote = "${opts.kbNote}";\n`,
        "modules/kb/cells/kb__node.ts": kbNodeSource(opts.kbBumped, opts.kbGoldenId),
        "modules/kb/cells/kb__secret.ts": kbSecretSource,
        "modules/kb/views/kb__nodes.sql": viewSql("kb__node"),
        "modules/kb/views/kb__secrets.sql": viewSql("kb__secret"),
        "modules/kb/resources/kb__api.ts": resourceSource("kb__api"),
        ...(opts.kbExtraResource ? { "modules/kb/resources/kb__extra.ts": resourceSource("kb__extra") } : {}),
        "modules/kb/resources/kb__vault.ts": resourceSource(
          "kb__vault",
          '.webhook({ signature_header: "x-sig", scheme: "hmac_sha256", vault_ref: "vault://kb__vault_whsec", tolerance_seconds: 300, target: "kb__secret.record", scope_key_from: "$.scope_key", partition_key_from: "$.id", payload_map: { id: "$.id" } })',
        ),
        "modules/kb/contracts/views/kb__graph.ts": externalSource("impact"),
        "modules/kb/contracts/views/kb__graph_internal.ts": externalSource("internal"),
        "modules/kb/scenarios/kb__basic.ts":
          'import { scenario } from "@capcli/sdk";\nexport default scenario("kb__basic").scope("tenant_a").run(async (t) => { await t.emit("kb__secret.record", { id: "s1" }); await t.drain(); });\n',
        "modules/kb/extensions/graph.ts": "export const ext = 1;\n",
        "modules/kb/tsconfig.json": "{}\n",
      }
    : {}),
});

const archiveOf = (files: Readonly<Record<string, string>>, opts: FixtureOpts): SourceArchive => {
  const digestOf = (id: string): string =>
    computeModuleDigestCore(
      Object.entries(files)
        .filter(([path]) => path.startsWith(`modules/${id}/`))
        .map(([path, text]) => ({ rel_path: path.slice(`modules/${id}/`.length), bytes: utf8Bytes(text) }))
        .filter((entry) => !entry.rel_path.startsWith("extensions/") && entry.rel_path !== "tsconfig.json"),
    );
  const modules = [
    ...(opts.includeKb
      ? [
          {
            id: "kb",
            source: "modules/kb",
            sha256: digestOf("kb"),
            exports: {
              cells: ["kb__node"],
              views: ["kb__nodes"],
              external_views: ["kb__graph.impact"],
              resources: opts.kbExtraResource ? ["kb__api", "kb__extra"] : ["kb__api"],
            },
          },
        ]
      : []),
    {
      id: "wf",
      source: "modules/wf",
      sha256: digestOf("wf"),
      exports: { cells: ["wf__run"], views: ["wf__runs"], external_views: [], resources: [] },
    },
  ];
  const manifest = JSON.stringify({
    capcli_version: "1.0.0",
    view_providers: opts.includeKb ? ["kb__graph"] : [],
    limits: DEFAULT_SYSTEM_LIMITS,
    blobs: DEFAULT_SYSTEM_BLOBS,
    modules,
  });
  return {
    entries: [
      { path: "system.manifest", bytes: utf8Bytes(manifest) },
      ...Object.entries(files).map(([path, text]) => ({ path, bytes: utf8Bytes(text) })),
    ],
  };
};

const failedStages = (report: VerifyReport): string[] =>
  report.stages.filter((stage) => !stage.ok).map((stage) => `${stage.stage}:${stage.diagnostics.map((d) => d.remedy).join(";")}`);

const errorOf = async (fn: () => Promise<unknown>): Promise<CapcliDomainError> => {
  try {
    await fn();
  } catch (err) {
    if (err instanceof CapcliDomainError) return err;
    throw err;
  }
  throw new Error("expected throw");
};

describe("composable modules e2e root + kb + wf", () => {
  test("verify, apply, permit, emit, drain, caps, bump, rollback, safe-retire lifecycle", async () => {
    const root = mkdtempSync(join(tmpdir(), "capcli-composable-e2e-"));
    roots.push(root);
    const workspaceDir = join(root, "ws");
    const stateDir = join(root, "state");
    mkdirSync(join(stateDir, "private", "keys"), { recursive: true });
    writeFileSync(join(stateDir, "private", "keys", "bundle-signing.key"), generateEd25519KeyPairSync().privateKeyPem, { mode: 0o600 });
    const v1Opts: FixtureOpts = { kbNote: "kb", kbBumped: false, kbGoldenId: "n1", kbExtraResource: false, includeKb: true };
    const v1Files = fixtureFiles(v1Opts);
    for (const [rel, text] of Object.entries(v1Files)) {
      const path = join(workspaceDir, ...rel.split("/"));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
    const v1Archive = archiveOf(v1Files, v1Opts);
    const manifestEntry = v1Archive.entries[0];
    if (manifestEntry === undefined) throw new Error("manifest entry missing");
    writeFileSync(join(workspaceDir, "system.manifest"), manifestEntry.bytes);
    const store = openEngineStore(join(stateDir, "private", "capcli.db"), { kind: "bootstrap" });
    const bundlesDir = join(stateDir, "public", "bundles");
    const vaultChecked: string[] = [];
    const applyOpts = {
      env: "sim" as const,
      principal: "human" as const,
      root_id: "root",
      proposed_by: "e2e",
      state_dir: stateDir,
      bundles_dir: bundlesDir,
      snapshot_dir: join(stateDir, "private", "snapshots"),
    };
    const vaultCheck = async (refs: readonly string[]): Promise<void> => {
      vaultChecked.push(...refs);
    };
    initRuntimeMeta(store, "inst_composable_e2e", INSTANCE);
    const rootGrant = grantPermit(store, {
      root_id: "root",
      principal: "human",
      taint: "clean",
      scope_key: "*",
      rights: ["*"],
      turn_budget: 100,
    });
    const rootAuth = {
      id: rootGrant.permit_id,
      root_id: "root",
      principal: "human" as const,
      taint: "clean" as const,
      scope_key: "*",
      rights: ["*"],
      turn_budget: 100,
    };
    const supervisor: ServerSupervisor = {
      state_dir: stateDir,
      token: "e2e-token",
      profile: "embedded",
      projections: async () => [],
      query_route: async () => ({
        items: [{ id: "n2", depth: 1 }],
        pagination: { has_more: false, next_cursor: null },
        read_epoch: 0,
        taint: "clean",
      }),
      sql_view_query: async () => ({
        items: [],
        pagination: { has_more: false, next_cursor: null },
        view_sha256: "0".repeat(64),
        result_sha256: "0".repeat(64),
        read_epoch: 0,
        taint: "clean",
      }),
      repair: async () => ({ rebuilt: true, high_water_commit_seq: 0, quarantined_count: 0 }),
      vault_scan: async () => ({ leaked: false }),
      vault_secret_set: async (ref) => ({ vault_ref: ref, set: true, vault_backend: "plaintext", source: "vault_file" }),
      vault_reload: async (refs) => ({ reloaded_count: refs.length, vault_backend: "plaintext", env_sourced_refs: [] }),
      vault_check: async (refs) => ({ ok: true, checked_count: refs.length }),
      server_config: () => undefined,
      restart_server: async () => undefined,
      stop: async () => undefined,
    };
    const rootCtx: SurfaceContext = {
      mode: "local",
      workspace_dir: workspaceDir,
      state_dir: stateDir,
      store_path: join(stateDir, "private", "capcli.db"),
      is_tty: false,
      pre_auth: rootAuth,
      supervisor,
    };
    const drain = async (bundleSha: string): Promise<void> => {
      for (let cycle = 0; cycle < 20; cycle += 1) {
        const batch = await runDispatchTick(
          store,
          join(bundlesDir, bundleSha),
          Date.now(),
          undefined,
          engineOptionsFor(store, stateDir, supervisor),
        );
        if (batch.claimed === 0) return;
      }
      throw new Error("drain exceeded cycles");
    };
    try {
      const report1 = await verifySystemArchive(store, v1Archive, {});
      expect(failedStages(report1)).toEqual([]);
      expect(report1.ok).toBe(true);
      expect(report1.stages.find((stage) => stage.stage === "view_isolation")?.ok).toBe(true);
      expect(report1.stages.find((stage) => stage.stage === "scenarios")?.ok).toBe(true);
      expect(report1.registry.modules?.every((m) => !m.exports.cells.includes("app"))).toBe(true);
      expect(report1.registry.modules?.find((m) => m.id === "kb")?.exports.cells).toContain("kb__node");
      expect(report1.registry.modules?.find((m) => m.id === "kb")?.exports.cells).not.toContain("kb__secret");
      expect(report1.registry.modules?.find((m) => m.id === "wf")?.exports.cells).toContain("wf__run");
      expect(report1.registry.modules?.find((m) => m.id === "wf")?.exports.cells).not.toContain("wf__hidden");
      expect(report1.registry.modules?.find((m) => m.id === "kb")?.exports.views).toContain("kb__nodes");
      expect(report1.registry.modules?.find((m) => m.id === "kb")?.exports.views).not.toContain("kb__secrets");
      expect(report1.registry.modules?.find((m) => m.id === "kb")?.exports.external_views).toContain("kb__graph.impact");
      expect(report1.registry.modules?.find((m) => m.id === "kb")?.exports.external_views).not.toContain("kb__graph.internal");
      expect(report1.registry.resources["kb__api"]?.http.base_url_ref).toBe("endpoint://kb__api_base");
      expect(report1.registry.resources["kb__api"]?.vault_refs).toContain("vault://kb__api_key");
      expect(report1.registry.cells["kb__node"]?.fixtures.some((fixture) => fixture.golden)).toBe(true);
      expect(report1.contracts_dts).toContain('"kb__node.create"');
      expect(report1.contracts_dts).toContain('"kb__graph.impact"');
      expect(report1.contracts_dts).not.toContain("kb__secret");
      expect(report1.contracts_dts).not.toContain("kb__secrets");
      expect(report1.contracts_dts).not.toContain("kb__vault");
      expect(report1.contracts_dts).not.toContain("kb__graph.internal");
      expect(report1.contracts_dts).not.toContain("wf__hidden");
      const skill = SKILL_MD_CARD;
      expect(skill).not.toContain("kb__secret");
      expect(skill).not.toContain("wf__hidden");
      expect(estimateTokenCountCore(utf8Bytes(skill).byteLength)).toBeLessThanOrEqual(500);
      expect(() => assertExternalViewQueryableCore(report1.registry, "kb__graph.impact")).not.toThrow();
      expect(() => assertExternalViewQueryableCore(report1.registry, "kb__graph.internal")).toThrow();
      const staged1: StagedBundleArtifact | undefined = report1.staged_bundle;
      if (staged1 === undefined) throw new Error("staged bundle missing");
      const applied1 = await applyBundleCutover(store, staged1, null, applyOpts, undefined, { vault_check: vaultCheck });
      expect(applied1.outcome).toBe("applied");
      expect(vaultChecked).toContain("vault://kb__api_key");
      expect(vaultChecked).toContain("vault://kb__vault_key");
      expect(readActiveRegistry(store)?.bundle_sha256).toBe(report1.bundle_sha256);

      const grantError = await errorOf(() => runPermitVerb(store, rootCtx, "grant", "", { rights: ["emit:kb__*"], scope_key: "tenant_a" }));
      expect(grantError.diagnostic.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
      expect(grantError.exit_code).toBe(1);
      const granted = await runPermitVerb(store, rootCtx, "grant", "", {
        rights: ["emit:kb__node.create", "view:kb__nodes"],
        scope_key: "tenant_a",
        taint: "untrusted",
        turn_budget: 10,
      });
      const permitId = granted.data["permit_id"];
      if (typeof permitId !== "string") throw new Error("permit_id missing");
      const agentCtx: SurfaceContext = {
        ...rootCtx,
        pre_auth: {
          id: permitId,
          root_id: "root",
          principal: "agent",
          taint: "untrusted",
          scope_key: "tenant_a",
          rights: ["emit:kb__node.create", "view:kb__nodes"],
          turn_budget: 10,
        },
      };
      const privateError = await errorOf(() => runEmitVerb(store, "kb__secret.record", '{"id":"s9"}', rootCtx, { scope_key: "tenant_a" }));
      expect(privateError.diagnostic.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
      expect(privateError.exit_code).toBe(1);
      const emitted = await runEmitVerb(store, "kb__node.create", '{"id":"n1"}', agentCtx, {});
      expect(emitted.ok).toBe(true);
      await drain(report1.bundle_sha256);
      expect(readCellJsonState(store, "kb__node", "tenant_a", "n1")).toEqual({ id: "n1", status: "open", note: "kb:0" });
      expect(readCellJsonState(store, "kb__secret", "tenant_a", "s1")).toBeNull();
      expect(readCellJsonState(store, "kb__secret", "tenant_a", "n1")).toEqual({ id: "n1", status: "open" });
      const secretTurn = withReadonlyViewDb(store, (db) =>
        db.get<{ scope_key: string; taint: string; budget_spent: number; outcome: string }>(
          "SELECT scope_key, taint, budget_spent, outcome FROM journal WHERE cell_type = 'kb__secret' ORDER BY seq DESC LIMIT 1",
        ),
      );
      expect(secretTurn).toEqual({ scope_key: "tenant_a", taint: "untrusted", budget_spent: 1, outcome: "committed" });
      const budgetLeft = withReadonlyViewDb(store, (db) =>
        db.get<{ turn_budget: number }>("SELECT turn_budget FROM permits WHERE id = ?", [permitId]),
      );
      expect(budgetLeft?.turn_budget).toBe(8);

      await runEmitVerb(store, "kb__node.create", '{"id":"n9"}', rootCtx, { scope_key: "tenant_b" });
      await drain(report1.bundle_sha256);
      const nodesView = report1.registry.views["kb__nodes"];
      if (nodesView === undefined) throw new Error("kb__nodes view missing");
      const queryScope = (scopeKey: string): string[] =>
        withReadonlyViewDb(store, (db) =>
          executeViewQuery(db, { ...nodesView, id: "kb__nodes", sql: viewSql("kb__node") }, { scope_key: scopeKey, params: {} }).items.map(
            (item) => String(item["partition_key"]),
          ),
        );
      expect(queryScope("tenant_a")).toEqual(["n1"]);
      expect(queryScope("tenant_b")).toEqual(["n9"]);

      const caps = await runStatusVerb(store, rootCtx, { caps: true });
      const capsText = JSON.stringify(caps.data);
      expect(capsText).not.toContain("kb__secret");
      expect(capsText).not.toContain("wf__hidden");
      expect(capsText).not.toContain("kb__vault");
      const capsModules = caps.data["modules"];
      if (!Array.isArray(capsModules)) throw new Error("caps modules missing");
      expect(capsModules.map((entry) => entry["id"])).toEqual(["kb", "wf"]);
      expect(estimateTokenCountCore(utf8Bytes(JSON.stringify(capsModules)).byteLength)).toBeLessThanOrEqual(150);

      inImmediateTxn(store, (db) => {
        db.run(
          "UPDATE cells SET status = 'quarantined' WHERE cell_type = 'kb__secret' AND scope_key = 'tenant_a' AND partition_key = 'n1'",
        );
      });
      const repaired = await runDataVerb(store, rootCtx, "repair", "kb__secret:n1", { confirm: true, scope_key: "tenant_a" });
      expect(repaired.data).toEqual({ cell_type: "kb__secret", partition_key: "n1" });
      const secretStatus = withReadonlyViewDb(store, (db) =>
        db.get<{ status: string }>(
          "SELECT status FROM cells WHERE cell_type = 'kb__secret' AND scope_key = 'tenant_a' AND partition_key = 'n1'",
        ),
      );
      expect(secretStatus?.status).not.toBe("quarantined");

      await runEmitVerb(store, "kb__node.create", '{"id":"n3"}', rootCtx, { scope_key: "tenant_a" });
      await runEmitVerb(store, "app.create", '{"id":"a1"}', rootCtx, { scope_key: "tenant_a" });
      const v2Opts: FixtureOpts = {
        kbNote: "kb2",
        kbBumped: true,
        kbGoldenId: "n2",
        kbExtraResource: true,
        includeKb: true,
      };
      const v2Files = fixtureFiles(v2Opts);
      expect(v2Files["cells/app.ts"]).toBe(v1Files["cells/app.ts"]);
      expect(v2Files["modules/wf/cells/wf__run.ts"]).toBe(v1Files["modules/wf/cells/wf__run.ts"]);
      const report2 = await verifySystemArchive(store, archiveOf(v2Files, v2Opts), {});
      expect(failedStages(report2)).toEqual([]);
      expect(report2.registry.cells["app"]).toEqual(report1.registry.cells["app"]);
      expect(report2.registry.cells["wf__run"]).toEqual(report1.registry.cells["wf__run"]);
      const staged2 = report2.staged_bundle;
      if (staged2 === undefined) throw new Error("staged v2 missing");
      const applied2 = await applyBundleCutover(
        store,
        staged2,
        report1.registry,
        { ...applyOpts, base_bundle_sha: report1.bundle_sha256 },
        undefined,
        { vault_check: vaultCheck },
      );
      expect(applied2.outcome).toBe("applied");
      expect(applied2.risk_card.unchanged_modules).toEqual(["wf"]);
      expect(applied2.risk_card.changed_modules).toEqual(["kb"]);
      expect(applied2.risk_card.authority_delta.join("\n")).toContain("emit:wf__run.start");
      expect(applied2.risk_card.egress_delta).toContain("+resource:kb__extra");
      expect(applied2.risk_card.golden_changed).toContain("kb__node.create");
      await drain(report2.bundle_sha256);
      expect(readCellJsonState(store, "kb__node", "tenant_a", "n3")?.["note"]).toBe("kb2:1");
      expect(readCellJsonState(store, "kb__secret", "tenant_a", "n3")).toEqual({ id: "n3", status: "open" });
      expect(readCellJsonState(store, "app", "tenant_a", "a1")).toEqual({ id: "a1", status: "open" });
      expect(readCellJsonState(store, "kb__node", "tenant_a", "n1")?.["note"]).toBe("kb:0");

      const rolledBack = await applyBundleCutover(
        store,
        staged1,
        report2.registry,
        { ...applyOpts, base_bundle_sha: report2.bundle_sha256 },
        undefined,
        { vault_check: vaultCheck, direction: "rollback" },
      );
      expect(rolledBack.outcome).toBe("applied");
      expect(readActiveRegistry(store)?.bundle_sha256).toBe(report1.bundle_sha256);
      const directions = withReadonlyViewDb(store, (db) =>
        db
          .all<{ state_diff_json: string }>("SELECT state_diff_json FROM journal WHERE target = 'bundle.changed' ORDER BY seq ASC")
          .map((row) => JSON.parse(row.state_diff_json)["direction"]),
      );
      expect(directions).toEqual(["forward", "forward", "rollback"]);

      const dropOpts: FixtureOpts = { kbNote: "kb", kbBumped: false, kbGoldenId: "n1", kbExtraResource: false, includeKb: false };
      const dropFiles = fixtureFiles(dropOpts);
      const dropBlocked = await verifySystemArchive(store, archiveOf(dropFiles, dropOpts), {});
      expect(dropBlocked.ok).toBe(false);
      expect(failedStages(dropBlocked).join("\n")).toContain("cannot drop module kb");
      for (const [scopeKey, id] of [
        ["tenant_a", "n1"],
        ["tenant_b", "n9"],
        ["tenant_a", "n3"],
      ] as const) {
        await runEmitVerb(store, "kb__node.purge", JSON.stringify({ id }), rootCtx, { scope_key: scopeKey });
      }
      await drain(report1.bundle_sha256);
      const purgeRows = withReadonlyViewDb(store, (db) =>
        db.all<{ target: string; outcome: string; error_code: string | null }>(
          "SELECT target, outcome, error_code FROM journal WHERE target LIKE '%purge%' ORDER BY seq ASC",
        ),
      );
      expect(purgeRows.every((row) => row.outcome === "committed" && row.error_code === null)).toBe(true);
      expect(purgeRows.length).toBe(6);
      expect(readCellJsonState(store, "kb__node", "tenant_a", "n1")).toBeNull();
      expect(readCellJsonState(store, "kb__secret", "tenant_a", "n1")).toBeNull();
      const dropOk = await verifySystemArchive(store, archiveOf(dropFiles, dropOpts), {});
      expect(failedStages(dropOk)).toEqual([]);
      expect(dropOk.ok).toBe(true);
      expect(dropOk.registry.cells["kb__node"]).toBeUndefined();
      expect(dropOk.registry.modules?.find((m) => m.id === "wf")?.exports.cells).toContain("wf__run");
    } finally {
      store.close();
    }
  }, 300_000);
});
