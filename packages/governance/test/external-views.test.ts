import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initRuntimeMeta, openEngineStore, readRuntimeMeta } from "@capcli/engine";
import {
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type ExternalViewSpec,
  type RegistryCellEntry,
  type RegistryJson,
  type SchemaNode,
  decodeExternalViewSpecCore,
  parseSystemManifest,
} from "@capcli/protocol";
import { commitStagedBundleCutover } from "../src/apply.wire.js";
import { checkCellAstPurityCore } from "../src/ast-purity.core.js";
import { parseTsSource } from "../src/ast.core.js";
import { buildManifestSeedJsonCore, emitRegistryJsonCore, isRuntimeArchiveEntry } from "../src/bundle.core.js";
import { emitContractsDtsCore } from "../src/bundle.core.js";
import { CELL_BOOTSTRAP } from "../src/bundler.wire.js";
import { parseLoadResult } from "../src/bundler.wire.js";
import { parseLoadedExternalViewsCore } from "../src/bundler.wire.js";
import { toRegistryCell } from "../src/bundler.wire.js";
import { analyzeDeltaCore } from "../src/diff.core.js";
import { checkExternalViewProvidersCore, checkRefReachabilityCore } from "../src/graph.core.js";
import { createScenarioHarness } from "../src/scenario.wire.js";
import { proveViewEntryWithRefsCore } from "../src/sql-proof.core.js";
import { readStagedSourceTexts } from "../src/staging.wire.js";
import { validateExternalViewSpecCore } from "../src/verify-views.wire.js";
import type { ScenarioHarnessArtifacts } from "../src/verify.types.js";

const str: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const opaque: SchemaNode = { kind: "opaque", meta: { tags: { source: "graph" } } };
const obj = (properties: Readonly<Record<string, SchemaNode>>, required: readonly string[]): SchemaNode => ({
  kind: "object",
  properties,
  required,
  additional_properties: false,
  meta: {},
});

const spec = (overrides: Partial<ExternalViewSpec> = {}): ExternalViewSpec => ({
  provider: "graph",
  view: "neighbors",
  doc: "graph neighbors",
  taint_policy: "aggregate",
  params: obj({ node_id: str }, ["node_id"]),
  row: obj({ node_id: str, payload: opaque }, ["node_id", "payload"]),
  sim_mock: [{ node_id: "n1", payload: { weight: 3 } }],
  ...overrides,
});

const cellEntry = (overrides: Partial<RegistryCellEntry> = {}): RegistryCellEntry => ({
  doc: "test cell",
  schema_ver: 1,
  concurrency: { mode: "partitioned", partition_by: "order_id" },
  required_rights: [],
  indexes: [],
  refs: [],
  outbound_edges: [],
  transitions: {},
  state_schema: null,
  messages: {},
  subscribes: {},
  fixtures: [],
  ...overrides,
});

const registry = (overrides: Partial<RegistryJson> = {}): RegistryJson => ({
  bundle_sha256: "aa".repeat(32),
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: DEFAULT_SYSTEM_BLOBS,
  cells: {},
  views: {},
  resources: {},
  ...overrides,
});

const INSTANCE_CONFIG = JSON.stringify({
  env: "sim",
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

describe("external view spec decode + validate (offline)", () => {
  test("decodes opaque + tags verbatim, rejects closed-key and taint violations", () => {
    const decoded = decodeExternalViewSpecCore(JSON.parse(JSON.stringify(spec())));
    expect(decoded).toEqual(spec());
    expect(() => decodeExternalViewSpecCore({ ...spec(), extra: 1 })).toThrow();
    expect(() => decodeExternalViewSpecCore({ ...spec(), taint_policy: "mixed" })).toThrow(/taint_policy/);
    expect(() => decodeExternalViewSpecCore({ ...spec(), provider: "Bad Provider" })).toThrow();
  });

  test("decodes every schema kind; rejects malformed schema nodes", () => {
    const rich = spec({
      params: obj(
        {
          kind: { kind: "enum", values: ["a", "b"], meta: {} },
          fixed: { kind: "literal", value: 1, meta: {} },
          tags: { kind: "array", items: str, meta: {} },
          maybe: { kind: "optional", inner: str, meta: {} },
          nil: { kind: "nullable", inner: str, meta: {} },
          reply: { kind: "io_reply", resource: "stripe", op: "charge", meta: {} },
        },
        ["kind"],
      ),
    });
    expect(decodeExternalViewSpecCore(JSON.parse(JSON.stringify(rich)))).toEqual(rich);
    const bad = (params: unknown) => () => decodeExternalViewSpecCore({ ...spec(), params });
    expect(bad({ kind: "nope", meta: {} })).toThrow(/schema kind/);
    expect(bad({ kind: "enum", values: [], meta: {} })).toThrow(/enum/);
    expect(bad({ kind: "object", properties: {}, required: ["x"], additional_properties: false, meta: {} })).toThrow(/required/);
    expect(bad({ kind: "object", properties: {}, required: [], additional_properties: true, meta: {} })).toThrow(/additional_properties/);
    expect(bad({ kind: "primitive", primitive: "date", meta: {} })).toThrow(/primitive/);
    expect(bad({ kind: "opaque", meta: { bogus: true } })).toThrow();
    expect(bad({ kind: "opaque", meta: { tags: { nested: {} } } })).toThrow(/meta\.tags/);
    expect(() => decodeExternalViewSpecCore({ ...spec(), sim_mock: [1] })).toThrow(/sim_mock/);
    expect(() => decodeExternalViewSpecCore(null)).toThrow(/must be an object/);
  });

  test("validate: sim_mock vs row, @secret in row/params, provider declaration", () => {
    expect(validateExternalViewSpecCore(spec(), ["graph"])).toEqual([]);
    const badMock = validateExternalViewSpecCore(spec({ sim_mock: [{ node_id: 7, payload: {} }] }), ["graph"]);
    expect(badMock.map((d) => d.code)).toEqual([DiagCode.E_VERIFY_VIEW]);
    expect(badMock[0]?.remedy).toContain("sim_mock[0]");
    const secretRow = spec({
      row: obj({ node_id: str, token: { kind: "primitive", primitive: "string", meta: { secret: true } } }, ["node_id", "token"]),
      sim_mock: [{ node_id: "n1", token: "x" }],
    });
    expect(validateExternalViewSpecCore(secretRow, ["graph"])[0]?.remedy).toContain("@secret");
    const secretParams = spec({
      params: obj({ api_key: { kind: "primitive", primitive: "string", meta: { secret: true } } }, ["api_key"]),
    });
    expect(validateExternalViewSpecCore(secretParams, ["graph"])[0]?.remedy).toContain("params.api_key");
    expect(validateExternalViewSpecCore(spec(), ["other"])[0]?.remedy).toContain("view_providers");
    expect(checkExternalViewProvidersCore({ "graph.neighbors": spec() }, undefined, [])[0]?.code).toBe(DiagCode.E_VERIFY_VIEW);
    expect(checkExternalViewProvidersCore({ "graph.neighbors": spec() }, ["graph"], ["order"])).toEqual([]);
  });

  test("loaded descriptors key by provider.view and reject duplicates; loader spawns no provider binary", () => {
    const raw = [{ spec: JSON.parse(JSON.stringify(spec())), file_path: "/stage/contracts/views/graph.ts" }];
    expect(Object.keys(parseLoadedExternalViewsCore(raw, (p) => p).external_views)).toEqual(["graph.neighbors"]);
    expect(() => parseLoadedExternalViewsCore([...raw, ...raw], (p) => p)).toThrow(/duplicate external view/);
    expect(CELL_BOOTSTRAP).toContain("request.external_views");
    expect(CELL_BOOTSTRAP).not.toContain("Bun.spawn");
    expect(CELL_BOOTSTRAP).not.toContain("child_process");
    const parsed = parseLoadResult(JSON.stringify({ cells: [], resources: [], external_views: raw, errors: {} }));
    expect(parsed.raw_external_views.length).toBe(1);
  });
});

describe("contracts.d.ts ExternalViews separation", () => {
  test("emits 6th interface separate from Views; opaque maps to JcsObject", () => {
    const dts = emitContractsDtsCore(
      registry({
        views: {
          buyer_risk: {
            key_col: "account_id",
            optional_params: [],
            fence_cols: [],
            volatile_cols: [],
            secret_cols: [],
            root_only: false,
            columns: [{ name: "account_id", type: "string", field_class: "key" }],
          },
        },
        external_views: { "graph.neighbors": spec() },
      }),
    );
    expect(dts).toContain("interface Views {");
    expect(dts).toContain("interface ExternalViews {");
    const viewsBlock = dts.slice(dts.indexOf("interface Views"), dts.indexOf("interface ExternalViews"));
    expect(viewsBlock).toContain('"buyer_risk"');
    expect(viewsBlock).not.toContain("graph.neighbors");
    const externalBlock = dts.slice(dts.indexOf("interface ExternalViews"));
    expect(externalBlock).toContain('"graph.neighbors"');
    expect(externalBlock).toContain('"payload": JcsObject');
    expect(dts).toContain("JcsObject");
  });

  test("empty registry still emits ExternalViews interface", () => {
    expect(emitContractsDtsCore(registry())).toContain("interface ExternalViews {}");
  });
});

describe("graph refs prefetch + registry invariants", () => {
  test("prefetch referencing ExternalView hard-fails E_VERIFY_VIEW; missing SQL view too", () => {
    const reg = registry({
      cells: {
        order: cellEntry({
          prefetch: {
            ext: { view_id: "graph.neighbors", params: {} },
            missing: { view_id: "nope_view", params: {} },
          },
        }),
      },
      external_views: { "graph.neighbors": spec() },
    });
    const diags = checkRefReachabilityCore(reg);
    expect(diags.length).toBe(2);
    expect(diags.every((d) => d.code === DiagCode.E_VERIFY_VIEW)).toBeTrue();
    expect(diags.map((d) => d.remedy).join("\n")).toContain("ExternalViews are banned from prefetch");
    expect(diags.map((d) => d.remedy).join("\n")).toContain("non-workspace view nope_view");
  });

  test("registry key mismatch is rejected", () => {
    const diags = checkRefReachabilityCore(registry({ external_views: { wrong_key: spec() } }));
    expect(diags[0]?.remedy).toContain("does not match graph.neighbors");
  });

  test("cell id colliding with external view provider fails E_VERIFY_VIEW, sliced too; non-colliding passes", () => {
    const colliding = registry({ cells: { graph: cellEntry() }, external_views: { "graph.neighbors": spec() } });
    for (const diags of [checkRefReachabilityCore(colliding), checkRefReachabilityCore(colliding, true)]) {
      expect(diags).toHaveLength(1);
      expect(diags[0]?.code).toBe(DiagCode.E_VERIFY_VIEW);
      expect(diags[0]?.culprit).toBe("cell");
      expect(diags[0]?.remedy).toContain("cell graph collides with external view provider graph");
      expect(diags[0]?.remedy).toContain("bare data-repair namespace");
      expect(diags[0]?.remedy).toContain("rename the cell or the provider");
    }
    const retired = registry({
      cells: { graph: cellEntry({ retired: true }) },
      external_views: { "graph.neighbors": spec(), "graph.impact": spec({ view: "impact" }) },
    });
    expect(checkRefReachabilityCore(retired)).toHaveLength(1);
    expect(checkRefReachabilityCore(registry({ cells: { order: cellEntry() }, external_views: { "graph.neighbors": spec() } }))).toEqual(
      [],
    );
  });

  test("cell id listed in view_providers fails E_VERIFY_VIEW even without an external view", () => {
    const manifestOnly = checkExternalViewProvidersCore({}, ["graph"], ["graph", "order"]);
    expect(manifestOnly).toHaveLength(1);
    expect(manifestOnly[0]?.code).toBe(DiagCode.E_VERIFY_VIEW);
    expect(manifestOnly[0]?.culprit).toBe("cell");
    expect(manifestOnly[0]?.remedy).toContain("collides with external view provider graph");
    expect(checkExternalViewProvidersCore({}, ["graph"], ["order"])).toEqual([]);
    expect(checkExternalViewProvidersCore({ "graph.neighbors": spec() }, ["graph"], ["graph"])).toHaveLength(1);
  });
});

describe("sql proof opaque ban", () => {
  const stateSchemas: Readonly<Record<string, SchemaNode>> = {
    order: obj({ tier: str, blob: opaque, nested: obj({ inner: opaque }, ["inner"]) }, ["tier", "blob", "nested"]),
  };
  const sql = (select: string): string =>
    `-- @cell order\n-- @key account_id\nSELECT partition_key AS account_id, ${select} FROM cells WHERE cell_type = 'order' AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY account_id ASC LIMIT :limit`;

  test("projection/json_extract touching s.opaque() hard-fails E_VERIFY_VIEW", () => {
    expect(() => proveViewEntryWithRefsCore("v_blob", sql("json_extract(json_state, '$.blob') AS blob"), stateSchemas).entry).toThrow(
      /s\.opaque\(\)/,
    );
    expect(() => proveViewEntryWithRefsCore("v_nested", sql("json_extract(json_state, '$.nested') AS nested"), stateSchemas).entry).toThrow(
      /s\.opaque\(\)/,
    );
    expect(
      () => proveViewEntryWithRefsCore("v_inner", sql("json_extract(json_state, '$.nested.inner') AS nested_inner"), stateSchemas).entry,
    ).toThrow();
  });

  test("non-opaque projection still proves", () => {
    const entry = proveViewEntryWithRefsCore("v_tier", sql("json_extract(json_state, '$.tier') AS tier"), stateSchemas).entry;
    expect(entry.columns.map((c) => c.name)).toEqual(["account_id", "tier"]);
  });
});

describe("ast purity externalView import placement", () => {
  const source = 'import { externalView, s } from "@capcli/sdk";\nexport default externalView("graph", "neighbors");\n';
  test("allowed under contracts/views/, rejected in cells/ and elsewhere", () => {
    expect(checkCellAstPurityCore(parseTsSource("contracts/views/graph.ts", source))).toEqual([]);
    const inCell = checkCellAstPurityCore(parseTsSource("cells/order.ts", source));
    expect(inCell.map((d) => d.remedy).join("\n")).toContain("externalView import only allowed under contracts/views/");
    const aliased = checkCellAstPurityCore(
      parseTsSource("cells/order.ts", 'import { externalView as ev } from "@capcli/sdk";\nexport const x = ev;\n'),
    );
    expect(aliased.length).toBeGreaterThan(0);
    const ns = checkCellAstPurityCore(
      parseTsSource("resources/r.ts", 'import * as sdk from "@capcli/sdk";\nexport const x = sdk.externalView;\n'),
    );
    expect(ns.map((d) => d.remedy).join("\n")).toContain("externalView import only allowed");
  });
});

describe("staging + bundle seed + registry mapper", () => {
  test("stages contracts/views/*.ts alongside resources; seed hashes them and registry carries external_views", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-ext-stage-"));
    try {
      mkdirSync(join(dir, "contracts", "views"), { recursive: true });
      mkdirSync(join(dir, "resources"), { recursive: true });
      writeFileSync(join(dir, "contracts", "views", "graph.ts"), "export default {};\n");
      writeFileSync(join(dir, "resources", "stripe.ts"), "export default {};\n");
      const sources = readStagedSourceTexts(dir);
      expect(Object.keys(sources.external_view_sources)).toEqual(["graph"]);
      expect(Object.keys(sources.resource_sources)).toEqual(["stripe"]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
    expect(isRuntimeArchiveEntry("contracts/views/graph.ts")).toBeTrue();
    const manifest = { ...parseSystemManifest(null), view_providers: ["graph"] };
    const archive = {
      entries: [{ path: "contracts/views/graph.ts", bytes: new TextEncoder().encode("export default {};\n") }],
    };
    const seedWith = buildManifestSeedJsonCore({
      archive,
      system_manifest: manifest,
      cells: {},
      views: {},
      resources: {},
      external_views: { "graph.neighbors": spec() },
      sha256_bytes: () => "ff".repeat(32),
    });
    expect(seedWith).toContain("contracts/views/graph.ts");
    expect(seedWith).toContain('"external_views"');
    expect(seedWith).toContain('"view_providers":["graph"]');
    const seedWithout = buildManifestSeedJsonCore({
      archive: { entries: [] },
      system_manifest: parseSystemManifest(null),
      cells: {},
      views: {},
      resources: {},
      external_views: {},
      sha256_bytes: () => "ff".repeat(32),
    });
    expect(seedWithout).not.toContain("external_views");
    const reg = emitRegistryJsonCore("bb".repeat(32), manifest, {}, {}, {}, { "graph.neighbors": spec() });
    expect(reg.external_views?.["graph.neighbors"]?.provider).toBe("graph");
    expect(emitRegistryJsonCore("bb".repeat(32), manifest, {}, {}, {}, {}).external_views).toBeUndefined();
  });

  test("CellManifest.meta passes verbatim into RegistryCellEntry.meta", () => {
    const entry = toRegistryCell({
      manifest: {
        id: "order",
        doc: "order cell",
        schema_ver: 1,
        concurrency: { mode: "partitioned", partition_by: "order_id" },
        retired: false,
        indexes: [],
        state_schema: null,
        required_rights: [],
        limits: {},
        meta: { team: "escrow", tier: 2 },
        messages: {},
        subscribes: {},
      },
      fixtures: [],
    });
    expect(entry.meta).toEqual({ team: "escrow", tier: 2 });
  });
});

describe("diff delta external views + providers", () => {
  test("added provider/view is authority delta; removed tightens; sim_mock-only is silent", () => {
    const withExt = registry({ external_views: { "graph.neighbors": spec() } });
    const added = analyzeDeltaCore(registry(), withExt);
    expect(added.authority).toContain("+view_provider:graph");
    expect(added.authority).toContain("+external_view:graph.neighbors");
    expect(added.loosening).toBeTrue();
    const removed = analyzeDeltaCore(withExt, registry());
    expect(removed.authority).toContain("-view_provider:graph");
    expect(removed.authority).toContain("-external_view:graph.neighbors");
    expect(removed.tightening).toBeTrue();
    const mockOnly = analyzeDeltaCore(
      withExt,
      registry({ external_views: { "graph.neighbors": spec({ sim_mock: [{ node_id: "n2", payload: {} }], doc: "new doc" }) } }),
    );
    expect(mockOnly.authority).toEqual([]);
    const taintChange = analyzeDeltaCore(
      withExt,
      registry({ external_views: { "graph.neighbors": spec({ taint_policy: "clean_only" }) } }),
    );
    expect(taintChange.authority).toContain("external_view_changed:graph.neighbors");
    expect(taintChange.tightening).toBeTrue();
  });
});

describe("scenario sim_mock external query", () => {
  test('t.query("provider.view") serves sim_mock offline with pagination + param validation', () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-ext-scenario-"));
    const store = openEngineStore(join(dir, "capcli.db"), { kind: "bootstrap" });
    try {
      initRuntimeMeta(store, "inst_ext", INSTANCE_CONFIG);
      const artifacts: ScenarioHarnessArtifacts = {
        system_manifest: parseSystemManifest(null),
        registry_cells: {},
        views: {},
        resources: {},
        external_views: {
          "graph.neighbors": spec({
            sim_mock: [
              { node_id: "n1", payload: {} },
              { node_id: "n2", payload: {} },
            ],
          }),
        },
        resource_owners: {},
        cell_manifests: {},
      };
      const harness = createScenarioHarness(store, dir, artifacts, "tenant_a", 1_700_000_000_000);
      const page1 = harness.query("graph.neighbors", { node_id: "n1", limit: 1 });
      expect(page1.items).toEqual([{ node_id: "n1", payload: {} }]);
      expect(page1.pagination).toEqual({ has_more: true, next_cursor: "1" });
      const page2 = harness.query("graph.neighbors", { node_id: "n1", limit: 1, cursor: "1" });
      expect(page2.items).toEqual([{ node_id: "n2", payload: {} }]);
      expect(page2.pagination.has_more).toBeFalse();
      expect(() => harness.query("graph.neighbors", {})).toThrow(/params invalid/);
      expect(() => harness.query("graph.missing", {})).toThrow(/unknown scenario view/);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe("direct cutover", () => {
  test("forward + rollback commit atomically; stale base rejected", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-ext-swap-"));
    const store = openEngineStore(join(dir, "capcli.db"), { kind: "bootstrap" });
    try {
      initRuntimeMeta(store, "inst_swap", INSTANCE_CONFIG);
      const stagedFor = (sha: string) => ({
        bundle_sha256: sha,
        bundle_dir: dir,
        registry: registry({ bundle_sha256: sha, external_views: { "graph.neighbors": spec() } }),
        contracts_dts: "",
        cell_js_files: {},
        vault_refs: [],
      });
      const activeSha = (): string | null => readRuntimeMeta(store).active_bundle_sha;
      const shaA = "a1".repeat(32);
      const shaB = "b2".repeat(32);
      const cutover = (sha: string, base: string | null, now_ms: number, direction: "forward" | "rollback" = "forward") =>
        commitStagedBundleCutover({
          store,
          staged: stagedFor(sha),
          expected_base_sha: base,
          cell_upgrades: [],
          signal_upgrades: [],
          now_ms,
          direction,
        });
      const fwd = await cutover(shaA, null, 1_700_000_000_000);
      expect(fwd.to_sha).toBe(shaA);
      expect(fwd.from_sha).toBeNull();
      expect(activeSha()).toBe(shaA);
      await cutover(shaB, shaA, 1_700_000_000_001);
      expect(activeSha()).toBe(shaB);
      const back = await cutover(shaA, shaB, 1_700_000_000_002, "rollback");
      expect(back.to_sha).toBe(shaA);
      expect(activeSha()).toBe(shaA);
      await expect(cutover(shaB, shaB, 1_700_000_000_003)).rejects.toThrow();
      expect(activeSha()).toBe(shaA);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
