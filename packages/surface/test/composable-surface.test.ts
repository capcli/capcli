import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initRuntimeMeta, matchPermitRightCore, openEngineStore } from "@capcli/engine";
import { computeModuleDigestCore } from "@capcli/governance";
import {
  CapcliDomainError,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type ExternalViewSpec,
  type ModuleManifestEntry,
  type RegistryCellEntry,
  type RegistryJson,
  type ResourceSpec,
  type SchemaNode,
  type ServerConfig,
  type ViewSpec,
  canonicalizeJcs,
  estimateTokenCountCore,
  parseJcs,
  utf8Bytes,
} from "@capcli/protocol";
import { type SqliteSession, openSqliteDatabase } from "@capcli/runtime";
import { renderSkillMd } from "../src/assets.wire.js";
import { buildApplyVerbResult } from "../src/bundle.wire.js";
import { runDataVerb } from "../src/data.wire.js";
import { runEmitVerb } from "../src/emit.wire.js";
import { assertTemplateModulesCore } from "../src/init-template.wire.js";
import { renderModuleTsconfig, renderWorktreeTsconfig } from "../src/init-template.wire.js";
import { runInitVerb } from "../src/init.wire.js";
import { assertGrantableRightsCore } from "../src/permit.wire.js";
import { assertExternalViewQueryableCore } from "../src/policy.core.js";
import { projectBundleSchemaCore } from "../src/projection.core.js";
import { projectCaps, toCapsSyncEntitiesCore } from "../src/projection.core.js";
import { runInspectTargetProjection } from "../src/projection.wire.js";
import type { SurfaceContext } from "../src/surface.types.js";
import type { CapcliTransportDeps } from "../src/surface.types.js";
import { runExternalQueryCycle } from "../src/sync-cycles.wire.js";
import { runQueryCycle } from "../src/sync-cycles.wire.js";
import { buildSyncDbConfig } from "../src/sync.core.js";

const inImmediateTxn = (store: { readonly dbPath: string }, fn: (db: SqliteSession) => void): void => {
  const db = openSqliteDatabase(store.dbPath, { pragmas: { busyTimeoutMs: 500 } });
  try {
    db.session.transaction(() => fn(db.session));
  } finally {
    db.close();
  }
};

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const tempRoot = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-composable-surface-"));
  roots.push(dir);
  return dir;
};

const str: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const obj = (properties: Readonly<Record<string, SchemaNode>>): SchemaNode => ({
  kind: "object",
  properties,
  required: Object.keys(properties),
  additional_properties: false,
  meta: {},
});

const cellEntry = (over: Partial<RegistryCellEntry> = {}): RegistryCellEntry => ({
  doc: "Cell doc.",
  schema_ver: 1,
  concurrency: { mode: "partitioned", partition_by: "id" },
  indexes: [],
  state_schema: obj({ id: str }),
  required_rights: [],
  messages: { ping: { schema: obj({ id: str }), require_clean: false } },
  subscribes: {},
  refs: [],
  outbound_edges: [],
  transitions: {},
  fixtures: [],
  ...over,
});

const viewEntry = (over: Partial<ViewSpec> = {}): ViewSpec => ({
  key_col: "id",
  optional_params: [],
  fence_cols: [],
  volatile_cols: [],
  secret_cols: [],
  root_only: false,
  columns: [{ name: "id", type: "string", field_class: "key" }],
  ...over,
});

const resourceEntry = (id: string): ResourceSpec => ({
  id,
  http: {
    base_url_ref: `endpoint://${id}`,
    auth: { type: "bearer", vault_ref: `vault://${id}/key` },
    rate_limit: { calls_per_min: 60, calls_per_month: 1000 },
  },
  operations: { call: { method: "POST", path: "/call", delivery: "idempotent", req: obj({ id: str }), res: obj({ id: str }) } },
  vault_refs: [`vault://${id}/key`],
});

const externalEntry = (view: string): ExternalViewSpec => ({
  provider: "kb__graph",
  view,
  doc: `${view} doc`,
  taint_policy: "aggregate",
  params: obj({ id: str }),
  row: obj({ id: str }),
  sim_mock: [],
});

const KB: ModuleManifestEntry = {
  id: "kb",
  source: "modules/kb",
  sha256: "a".repeat(64),
  exports: {
    cells: ["kb__node"],
    views: ["kb__nodes"],
    external_views: ["kb__graph.impact"],
    resources: ["kb__api"],
  },
};
const WF: ModuleManifestEntry = {
  id: "wf",
  source: "modules/wf",
  sha256: "b".repeat(64),
  exports: { cells: ["wf__run"], views: [], external_views: [], resources: [] },
};

const registry = (): RegistryJson => ({
  bundle_sha256: "c".repeat(64),
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: DEFAULT_SYSTEM_BLOBS,
  modules: [KB, WF],
  cells: {
    app: cellEntry(),
    kb__node: cellEntry({ module: "kb", visibility: "public" }),
    kb__secret: cellEntry({ module: "kb", visibility: "private" }),
    wf__run: cellEntry({ module: "wf", visibility: "public" }),
    wf__hidden: cellEntry({ module: "wf", visibility: "private" }),
  },
  views: {
    app_view: viewEntry(),
    kb__nodes: viewEntry(),
    kb__secret_view: viewEntry(),
  },
  resources: {
    stripe: resourceEntry("stripe"),
    kb__api: resourceEntry("kb__api"),
    kb__vault: resourceEntry("kb__vault"),
  },
  external_views: {
    "kb__graph.impact": externalEntry("impact"),
    "kb__graph.hidden": externalEntry("hidden"),
  },
});

const errorCodeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof CapcliDomainError) return err.diagnostic.code;
    throw err;
  }
  throw new Error("expected throw");
};
const errorRemedyOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof CapcliDomainError) return err.diagnostic.remedy;
    throw err;
  }
  throw new Error("expected throw");
};

describe("bundle.schema module projection", () => {
  test("projects module and visibility verbatim for public and private cells and views", () => {
    const schema = projectBundleSchemaCore({
      registry: registry(),
      bundle_sha256: "c".repeat(64),
      scopeKey: "*",
      filters: {},
      matchRight: () => true,
    });
    expect(schema.cells["kb__node"]?.module).toBe("kb");
    expect(schema.cells["kb__node"]?.visibility).toBe("public");
    expect(schema.cells["kb__secret"]?.module).toBe("kb");
    expect(schema.cells["kb__secret"]?.visibility).toBe("private");
    expect(schema.cells["app"]?.module).toBeUndefined();
    expect(schema.views["kb__nodes"]?.visibility).toBe("public");
    expect(schema.views["kb__secret_view"]?.module).toBe("kb");
    expect(schema.views["kb__secret_view"]?.visibility).toBe("private");
  });
});

describe("permit grant module law", () => {
  const allow = (): boolean => true;
  test("explicit public module grants work", () => {
    expect(() =>
      assertGrantableRightsCore(
        registry(),
        ["*"],
        [
          "emit:kb__node.ping",
          "emit:kb__node.*",
          "view:kb__node",
          "view:kb__nodes",
          "view:kb__graph.impact",
          "io:kb__api.call",
          "view:resource:kb__api",
        ],
        allow,
      ),
    ).not.toThrow();
    expect(() => assertGrantableRightsCore(registry(), ["*"], ["emit:*", "view:*", "io:*"], allow)).not.toThrow();
  });

  test("private cell, view, external view, and resource grants reject E_CONTRACT_VIOLATION", () => {
    const rights = [
      "emit:kb__secret.ping",
      "emit:kb__secret.*",
      "view:kb__secret",
      "view:kb__secret_view",
      "view:kb__graph.hidden",
      "io:kb__vault.call",
      "view:resource:kb__vault",
      "outbox:claim:kb__vault",
      "approve:kb__secret.gate",
    ];
    for (const right of rights) {
      expect(errorCodeOf(() => assertGrantableRightsCore(registry(), ["*"], [right], allow))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    }
  });

  test("namespace wildcard variants reject E_CONTRACT_VIOLATION, known and unknown modules", () => {
    const rights = [
      "emit:kb__*",
      "view:kb__*",
      "io:kb__*",
      "io:kb__*.call",
      "emit:kb__*.ping",
      "approve:kb__*",
      "emit:zz__*",
      "view:zz__*",
    ];
    for (const right of rights) {
      expect(errorCodeOf(() => assertGrantableRightsCore(registry(), ["*"], [right], allow))).toBe(DiagCode.E_CONTRACT_VIOLATION);
      expect(errorRemedyOf(() => assertGrantableRightsCore(registry(), ["*"], [right], allow))).toContain("namespace wildcard");
    }
    expect(errorCodeOf(() => assertGrantableRightsCore(null, ["*"], ["emit:kb__*"], allow))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });

  test("alias rights sourced from public cells naming private targets reject", () => {
    const reg = registry();
    const aliased: RegistryJson = {
      ...reg,
      cells: {
        ...reg.cells,
        app: cellEntry({
          required_rights: ["io:kb__vault.call"],
          messages: {
            ping: { schema: obj({ id: str }), require_clean: false, require_right: "approve:kb__secret.gate" },
          },
        }),
      },
    };
    expect(errorCodeOf(() => assertGrantableRightsCore(aliased, ["*"], ["io:kb__vault.call"], allow))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(errorCodeOf(() => assertGrantableRightsCore(aliased, ["*"], ["approve:kb__secret.gate"], allow))).toBe(
      DiagCode.E_CONTRACT_VIOLATION,
    );
  });
});

describe("caps module projection", () => {
  const permit = { id: "p1", principal: "human" as const, taint: "clean" as const, scope_key: "*", rights: ["*"] };
  const capsOf = (opts: { readonly module?: string; readonly slice?: string; readonly attentionOnly?: boolean }) =>
    projectCaps({
      registry: registry(),
      permit,
      liveCells: [
        { cellType: "kb__secret", rows: 3, statusCounts: {}, quarantined: 2, dlq: 1 },
        { cellType: "kb__node", rows: 5, statusCounts: {}, quarantined: 0, dlq: 0 },
      ],
      ambiguousByResource: { kb__vault: 4, kb__api: 1, stripe: 0 },
      pendingApplies: [],
      servers: [
        { id: "kb__graph", status: "up", lag_commit_seq: 0, quarantined_count: 0, degraded: false },
        { id: "wf__hidden_srv", status: "up", lag_commit_seq: 0, quarantined_count: 0, degraded: false },
      ],
      opts: { attentionOnly: opts.attentionOnly ?? false, module: opts.module, slice: opts.slice, scopeKey: "*" },
      matchRight: matchPermitRightCore,
    });

  test("default collapses modules and omits private internals", () => {
    const caps = capsOf({});
    expect(caps.cells.map((c) => c.id)).toEqual(["app"]);
    expect(caps.views).toEqual(["app_view"]);
    expect(caps.resources.map((r) => r.id)).toEqual(["stripe"]);
    expect(caps.modules).toEqual([
      { id: "kb", cells_total: 2, exported_cells: 1, quarantined: 2, dlq: 1, ambiguous: 5 },
      { id: "wf", cells_total: 2, exported_cells: 1, quarantined: 0, dlq: 0, ambiguous: 0 },
    ]);
    expect(caps.module_filter).toBeUndefined();
    expect(caps.servers.map((s) => s.id)).toEqual(["kb__graph"]);
    const text = JSON.stringify(caps);
    expect(text).not.toContain("kb__secret");
    expect(text).not.toContain("wf__hidden");
    expect(text).not.toContain("kb__vault");
    const entities = toCapsSyncEntitiesCore(caps);
    expect(entities.filter((e) => e["kind"] === "module").map((e) => e["name"])).toEqual(["kb", "wf"]);
    expect(JSON.stringify(entities)).not.toContain("kb__secret");
  });

  test("--module expands public exports only; --slice <module> also expands private", () => {
    const expanded = capsOf({ module: "kb" });
    expect(expanded.module_filter).toBe("kb");
    expect(expanded.cells.map((c) => c.id)).toContain("kb__node");
    expect(expanded.cells.map((c) => c.id)).not.toContain("kb__secret");
    expect(expanded.views).toContain("kb__nodes");
    expect(expanded.views).not.toContain("kb__secret_view");
    expect(expanded.resources.map((r) => r.id)).toContain("kb__api");
    expect(expanded.resources.map((r) => r.id)).not.toContain("kb__vault");

    const sliced = capsOf({ module: "kb", slice: "kb" });
    expect(sliced.cells.map((c) => c.id)).toContain("kb__secret");
    expect(sliced.views).toContain("kb__secret_view");
    expect(sliced.resources.map((r) => r.id)).toContain("kb__vault");
    expect(sliced.cells.find((c) => c.id === "kb__secret")?.in_slice).toBe(true);

    expect(capsOf({ slice: "wf" }).servers.map((s) => s.id)).toContain("wf__hidden_srv");
    const sliceOnly = capsOf({ slice: "kb" });
    expect(sliceOnly.cells.map((c) => c.id)).toContain("kb__secret");

    const crossSlice = capsOf({ module: "kb", slice: "wf" });
    expect(crossSlice.cells.map((c) => c.id)).not.toContain("kb__secret");
  });

  test("unknown module fails typed", () => {
    expect(errorCodeOf(() => capsOf({ module: "zz" }))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(errorRemedyOf(() => capsOf({ module: "zz" }))).toContain('unknown --module "zz"');
  });

  test("module rows fit the L2 token cage under module-count blowup, attention first", () => {
    const modules: ModuleManifestEntry[] = Array.from({ length: 60 }, (_, i) => {
      const id = `m${String(i).padStart(2, "0")}`;
      return { id, source: `modules/${id}`, sha256: "d".repeat(64), exports: { cells: [], views: [], external_views: [], resources: [] } };
    });
    const cells: Record<string, RegistryCellEntry> = { app: cellEntry() };
    for (const entry of modules) cells[`${entry.id}__hidden`] = cellEntry({ module: entry.id, visibility: "private" });
    const caps = projectCaps({
      registry: { ...registry(), modules, cells, views: {}, resources: {}, external_views: {} },
      permit,
      liveCells: [{ cellType: "m59__hidden", rows: 1, statusCounts: {}, quarantined: 9, dlq: 0 }],
      ambiguousByResource: {},
      pendingApplies: [],
      servers: [],
      opts: { attentionOnly: false, scopeKey: "*" },
      matchRight: matchPermitRightCore,
    });
    expect(caps.modules?.[0]?.id).toBe("m59");
    expect(caps.has_more).toBe(true);
    const tokens = estimateTokenCountCore(utf8Bytes(JSON.stringify(caps.modules ?? [])).byteLength);
    expect(tokens).toBeLessThanOrEqual(150);
    expect(JSON.stringify(caps)).not.toContain("__hidden");
  });
});

describe("skill and scaffold surfaces", () => {
  test("SKILL.md fits cage with zero private internals", () => {
    const md = renderSkillMd();
    expect(estimateTokenCountCore(utf8Bytes(md).byteLength)).toBeLessThanOrEqual(500);
    expect(md).not.toContain("kb__secret");
    expect(md).not.toContain("wf__hidden");
    expect(md).toContain("--module <id>");
  });

  test("root tsconfig excludes modules/** and module tsconfig is module-local", () => {
    const root = parseJcs(renderWorktreeTsconfig());
    expect(JSON.stringify(root)).toContain('"exclude":["modules/**"]');
    const moduleText = renderModuleTsconfig();
    const parsed = parseJcs(moduleText);
    expect(JSON.stringify(parsed)).toContain('"./contracts.d.ts"');
    expect(JSON.stringify(parsed)).toContain('"extensions/**"');
    expect(moduleText).toContain("../../.capcli/worktree/sdk/index.d.ts");
    expect(moduleText).not.toContain("modules/kb");
  });

  test("apply risk_card omits undefined module fields and keeps present ones", () => {
    const bare = buildApplyVerbResult({
      outcome: "applied",
      bundle_sha256: "e".repeat(64),
      change_class: "additive_surface",
      risk_card: { authority_delta: [], egress_delta: [], golden_changed: [], affected_cells: 1 },
    });
    expect(bare.data["risk_card"]).toEqual({ authority_delta: [], egress_delta: [], golden_changed: [], affected_cells: 1 });
    const withModules = buildApplyVerbResult({
      outcome: "applied",
      bundle_sha256: "e".repeat(64),
      change_class: "additive_surface",
      risk_card: {
        authority_delta: ["io:kb__api.call"],
        egress_delta: [],
        golden_changed: [],
        affected_cells: 2,
        unchanged_modules: ["wf"],
        changed_modules: ["kb"],
      },
    });
    expect(withModules.data["risk_card"]).toEqual({
      authority_delta: ["io:kb__api.call"],
      egress_delta: [],
      golden_changed: [],
      affected_cells: 2,
      unchanged_modules: ["wf"],
      changed_modules: ["kb"],
    });
  });
});

describe("init template module law", () => {
  const moduleFiles: Readonly<Record<string, string>> = {
    "modules/kb/cells/kb__node.ts": "export const node = 1;\n",
    "modules/kb/contracts/views/kb__graph.ts": "export const graph = 1;\n",
    "modules/kb/extensions/graph.ts": "export const ext = 1;\n",
    "modules/kb/tsconfig.json": "{}\n",
  };
  const digestOf = (files: Readonly<Record<string, string>>): string =>
    computeModuleDigestCore(
      Object.entries(files)
        .filter(([path]) => !path.includes("/extensions/") && !path.endsWith("/tsconfig.json"))
        .map(([path, text]) => ({ rel_path: path.slice("modules/kb/".length), bytes: utf8Bytes(text) })),
    );
  const manifestText = (sha256: string, extra: Readonly<Record<string, unknown>> = {}): string =>
    JSON.stringify({
      capcli_version: "1.0.0",
      limits: DEFAULT_SYSTEM_LIMITS,
      blobs: DEFAULT_SYSTEM_BLOBS,
      view_providers: ["kb__graph"],
      modules: [{ ...KB, sha256 }],
      ...extra,
    });
  const server = (id: string): ServerConfig => ({
    id,
    kind: "view",
    bin: `private/extensions/${id}/entry.js`,
    bin_sha256: "f".repeat(64),
    data_dir: `private/servers/${id}`,
    read_after_write: true,
    max_restart_attempts: 1,
  });
  const payloadOf = (files: Readonly<Record<string, string>>): ReadonlyMap<string, Uint8Array> =>
    new Map(Object.entries(files).map(([path, text]) => [path, utf8Bytes(text)]));

  test("exact canonical digest and qualified provider server pass", () => {
    expect(() =>
      assertTemplateModulesCore({
        systemManifestText: manifestText(digestOf(moduleFiles)),
        payload: payloadOf(moduleFiles),
        servers: [server("kb__graph")],
        viewProviders: ["kb__graph"],
      }),
    ).not.toThrow();
  });

  test("digest tamper, bare provider, undeclared module, and manifest servers reject", () => {
    const good = digestOf(moduleFiles);
    expect(
      errorRemedyOf(() =>
        assertTemplateModulesCore({
          systemManifestText: manifestText(good),
          payload: payloadOf({ ...moduleFiles, "modules/kb/cells/kb__node.ts": "export const node = 2;\n" }),
          servers: [server("kb__graph")],
          viewProviders: ["kb__graph"],
        }),
      ),
    ).toContain("sha256 mismatch");
    expect(
      errorRemedyOf(() =>
        assertTemplateModulesCore({
          systemManifestText: manifestText(good),
          payload: payloadOf(moduleFiles),
          servers: [server("graph")],
          viewProviders: ["kb__graph"],
        }),
      ),
    ).toContain("module-qualified provider id");
    expect(
      errorRemedyOf(() =>
        assertTemplateModulesCore({
          systemManifestText: manifestText(good),
          payload: payloadOf(moduleFiles),
          servers: [server("zz__graph")],
          viewProviders: ["kb__graph"],
        }),
      ),
    ).toContain("undeclared module");
    expect(
      errorRemedyOf(() =>
        assertTemplateModulesCore({
          systemManifestText: manifestText(good, { servers: [] }),
          payload: payloadOf(moduleFiles),
          servers: [],
          viewProviders: ["kb__graph"],
        }),
      ),
    ).toContain("instance.json.servers only");
    expect(
      errorRemedyOf(() =>
        assertTemplateModulesCore({
          systemManifestText: manifestText(good),
          payload: payloadOf({ ...moduleFiles, "modules/zz/cells/zz__x.ts": "export const x = 1;\n" }),
          servers: [server("kb__graph")],
          viewProviders: ["kb__graph"],
        }),
      ),
    ).toContain("undeclared module");
    expect(
      errorRemedyOf(() =>
        assertTemplateModulesCore({
          systemManifestText: manifestText(good),
          payload: payloadOf({ ...moduleFiles, "modules/kb/private/secret.ts": "export const s = 1;\n" }),
          servers: [server("kb__graph")],
          viewProviders: ["kb__graph"],
        }),
      ),
    ).toContain("private/");
  });
});

describe("private runtime surface gates", () => {
  test("query and external-query private targets reject E_CONTRACT_VIOLATION before rights", () => {
    expect(errorCodeOf(() => assertExternalViewQueryableCore(registry(), "kb__secret_view"))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(errorCodeOf(() => assertExternalViewQueryableCore(registry(), "kb__graph.hidden"))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(() => assertExternalViewQueryableCore(registry(), "kb__nodes")).not.toThrow();
    expect(() => assertExternalViewQueryableCore(registry(), "kb__graph.impact")).not.toThrow();
  });

  test("emit, query, external-query reject private; inspect and data repair private work", async () => {
    const stateDir = tempRoot();
    const store = openEngineStore(join(stateDir, "private", "capcli.db"), { kind: "bootstrap" });
    const auth = {
      id: "perm_root",
      root_id: "root",
      principal: "human" as const,
      taint: "clean" as const,
      scope_key: "tenant",
      rights: ["*"],
      turn_budget: 100,
    };
    const ctx: SurfaceContext = {
      mode: "local",
      workspaceDir: stateDir,
      stateDir,
      storePath: join(stateDir, "private", "capcli.db"),
      isTty: false,
      preAuth: auth,
    };
    try {
      initRuntimeMeta(
        store,
        "inst_composable",
        JSON.stringify({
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
        }),
      );
      const reg = registry();
      inImmediateTxn(store, (db) => {
        db.run(
          "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', 1000)",
          [reg.bundle_sha256, canonicalizeJcs(reg)],
        );
        db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [reg.bundle_sha256]);
        db.run(
          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, last_ts) VALUES ('kb__secret', 'tenant', 'pk1', 1, 1, 'clean', '{}', 'quarantined', 1000)",
        );
      });
      const emitError = await runEmitVerb(store, "kb__secret.ping", "{}", ctx, {}).then(
        () => null,
        (err: unknown) => (err instanceof CapcliDomainError ? err : null),
      );
      expect(emitError?.diagnostic.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
      const dryError = await runEmitVerb(store, "kb__secret.ping", "{}", ctx, { dry_run: true }).then(
        () => null,
        (err: unknown) => (err instanceof CapcliDomainError ? err : null),
      );
      expect(dryError?.diagnostic.code).toBe(DiagCode.E_CONTRACT_VIOLATION);

      const deps: CapcliTransportDeps = {
        store,
        workspaceDir: stateDir,
        stateDir,
        endpoint: undefined,
        supervisor: undefined,
        mirror: undefined,
        permitToken: undefined,
        headers: {},
        isTty: false,
        syncDb: buildSyncDbConfig(stateDir),
        syncDbHandle: {
          consumeRebuildOutcome: () => null,
          hmacKey: async () => "test-hmac",
          getBaseline: () => null,
          getScopeMeta: () => null,
          putState: () => undefined,
          close: () => undefined,
        },
        mode: "local",
      };
      const input = { command: "query", args: {}, sync: { format: "json" as const }, headers: {}, traceId: "t1" };
      const queryError = await runQueryCycle({
        deps,
        input,
        verb: "query",
        viewId: "kb__secret_view",
        inspectParams: {},
        principal: "human",
        scopeKey: "tenant",
        effectiveTty: false,
      }).then(
        () => null,
        (err: unknown) => (err instanceof CapcliDomainError ? err : null),
      );
      expect(queryError?.diagnostic.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
      const externalError = await runExternalQueryCycle({
        deps,
        input,
        target: "kb__graph.hidden",
        params: {},
        principal: "human",
        scopeKey: "tenant",
        effectiveTty: false,
      }).then(
        () => null,
        (err: unknown) => (err instanceof CapcliDomainError ? err : null),
      );
      expect(externalError?.diagnostic.code).toBe(DiagCode.E_CONTRACT_VIOLATION);

      const inspected = runInspectTargetProjection(store, auth, "kb__secret", {});
      expect(inspected.kind).toBe("result");
      if (inspected.kind === "result") expect(inspected.result.data["id"]).toBe("kb__secret");

      const repaired = await runDataVerb(store, ctx, "repair", "kb__secret:pk1", { confirm: true });
      expect(repaired.data).toEqual({ cell_type: "kb__secret", partition_key: "pk1" });
    } finally {
      store.close();
    }
  });

  test("init worktree --slice <module> writes module-local contracts and tsconfig; spoof slice rejects", async () => {
    const ws = tempRoot();
    const stateDir = join(ws, ".capcli");
    mkdirSync(join(ws, "modules", "kb", "cells"), { recursive: true });
    mkdirSync(join(ws, "modules", "zz", "cells"), { recursive: true });
    writeFileSync(join(ws, "modules", "kb", "cells", "kb__node.ts"), "export const node = 1;\n");
    writeFileSync(join(ws, "modules", "zz", "cells", "zz__x.ts"), "export const x = 1;\n");
    writeFileSync(
      join(ws, "system.manifest"),
      JSON.stringify({
        capcli_version: "1.0.0",
        limits: DEFAULT_SYSTEM_LIMITS,
        blobs: DEFAULT_SYSTEM_BLOBS,
        modules: [KB],
      }),
    );
    const ctx: SurfaceContext = {
      mode: "local",
      workspaceDir: ws,
      stateDir,
      storePath: join(stateDir, "private", "capcli.db"),
      isTty: false,
    };
    const noRpc = {
      invokeControlVerb: async (): Promise<never> => {
        throw new Error("no rpc in composable surface test");
      },
    };
    const result = await runInitVerb(ctx, { slice: "kb" }, ["worktree"], noRpc);
    expect(result.ok).toBe(true);
    expect(result.data["module"]).toBe("kb");
    expect(existsSync(join(ws, "modules", "kb", "contracts.d.ts"))).toBe(true);
    expect(existsSync(join(ws, "modules", "kb", "tsconfig.json"))).toBe(true);
    expect(readFileSync(join(ws, "modules", "kb", "tsconfig.json"), "utf8")).toContain('"./contracts.d.ts"');
    const spoof = await runInitVerb(ctx, { slice: "zz" }, ["worktree"], noRpc).then(
      () => null,
      (err: unknown) => (err instanceof CapcliDomainError ? err : null),
    );
    expect(spoof?.diagnostic.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(spoof?.diagnostic.remedy).toContain('unknown --slice "zz"');
  });
});
