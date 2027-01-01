import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type JournalRow, openEngineStore } from "@capcli/engine";
import {
  type CaughtFailure,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type ExternalViewSpec,
  type MirrorLease,
  type RegistryCellEntry,
  type RegistryJson,
  type SchemaNode,
  type VerbResult,
  type ViewSpec,
  parseExternalViewTargetCore,
  renderHelpTextCore,
} from "@capcli/protocol";
import { createAsyncLock, wrapFsErr } from "@capcli/runtime";
import { BUNDLE_ENTRY_RE, validateBundleExportFilesCore, writeBundleExportFiles } from "../src/archive.wire.js";
import { embeddedAssetsDir } from "../src/assets-integrity.wire.js";
import { readExportedBundleBytes, readExportedBundleDir, readLatestBundleSha } from "../src/bundle.wire.js";
import {
  CAPS_VIEW_ENTRY,
  computeSnapshotSha,
  projectCaps,
  projectDrift,
  projectServersCore,
  summarizeCoverage,
  toCapsSyncEntitiesCore,
} from "../src/caps-projection.core.js";
import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore } from "../src/default-views.core.js";
import { readPipedStdin, scheduleAfterReply, startDispatchInterval } from "../src/dispatch-timer.wire.js";
import { buildPagedHelpResult } from "../src/dispatch.wire.js";
import { extractFenceTargetKeyCore } from "../src/fence-key.core.js";
import {
  projectDryRunMatch,
  projectInspectCell,
  projectInspectCorr,
  projectInspectPermit,
  projectInspectResource,
  projectInspectTurn,
  projectSessionSummary,
  resolveInspectTargetCore,
  resolveStaticInspectTargetCore,
} from "../src/inspect.core.js";
import { mergeBoundaryPaginationCore, toJcsObjectCore, withCursorFooterCore, withFrameMetaCore } from "../src/jcs-payload.core.js";
import { materializeWorktreeSdk, writeBundleFiles } from "../src/materialize.wire.js";
import { projectAttentionSnapshot, renderPrometheusMetrics } from "../src/metrics.core.js";
import { createMirrorController, createS3Deps, isFatalMirrorFailure } from "../src/mirror-controller.wire.js";
import { flushMirrorOnStop, resolveWorkspaceMirror, syncMirrorOnCommit } from "../src/mirror-sync.wire.js";
import {
  renderInstanceConfig,
  renderRootConfig,
  renderScaffoldFromCorr,
  renderScaffoldTarget,
  renderWorkspaceManifest,
  renderWorktreeTsconfig,
} from "../src/scaffold.core.js";
import { readSkillMdFile, syncSkillMd } from "../src/skill.wire.js";
import {
  assertInspectFlagApplicabilityCore,
  assertKnownSlice,
  assertSyncFlagsAllowedCore,
  normalizeTurnsLimitCore,
  okTransportOutcomeCore,
  resolveMirrorUriCore,
  resolveTransportAuthTokenCore,
  resolveTransportCommandSpecCore,
} from "../src/surface-policy.core.js";
import { openSyncCacheDb } from "../src/sync-cache.wire.js";
import { buildSyncDbConfig } from "../src/sync.core.js";
import { receiptOutResult } from "../src/transport.wire.js";

import { buildSyncScopeMeta, isStaleBaseline, saveSyncState } from "../src/sync-read.wire.js";
import {
  compileEntityPolicyConfigCore,
  externalViewEntryCore,
  mergeFenceFieldsCore,
  resolveExternalViewSpecCore,
  resolveRegisteredViewEntryCore,
  scalarFenceColsCore,
} from "../src/sync.core.js";
import {
  buildAuthzIdentityCore,
  buildAuthzIdentityKeyCore,
  buildQueryFiltersCore,
  extractScopeParamsCore,
  mergeKnownFieldsCore,
  parseScopeMetadataCore,
} from "../src/sync.core.js";
import type { SyncSession } from "../src/transport.types.js";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const tempRoot = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-covcore-"));
  roots.push(dir);
  return dir;
};
const enc = new TextEncoder();
const objSchema = (props: Record<string, SchemaNode>): SchemaNode => ({
  kind: "object",
  properties: props,
  required: Object.keys(props),
  additional_properties: false,
  meta: {},
});
const strSchema: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };

const cellEntry = (over: Partial<RegistryCellEntry> = {}): RegistryCellEntry => ({
  doc: "Order cell does things. More detail follows here.",
  schema_ver: 2,
  concurrency: { mode: "partitioned", partition_by: "id" },
  indexes: ["status", ["status", "id"]],
  state_schema: objSchema({ id: strSchema, status: strSchema }),
  required_rights: ["emit:order.open"],
  messages: {
    open: { schema: objSchema({ id: strSchema }), require_clean: true, transitions: [["null", "awaiting_approval"]] },
    approve: {
      schema: objSchema({ id: strSchema }),
      require_clean: false,
      require_right: "approve:order.gate",
      transitions: [["awaiting_approval", "approved"]],
    },
  },
  subscribes: { "topic.x": { schema: objSchema({ id: strSchema }), require_clean: false } },
  refs: [{ path: "$.open.buyer_id", target_cell: "buyer" }],
  outbound_edges: ["buyer"],
  transitions: { open: [["null", "awaiting_approval"]] },
  fixtures: [
    { name: "open_happy", golden: true, state: null, message: "open", payload: { id: "o1" }, expect_effects: [{ kind: "Mutate" }] },
  ],
  ...over,
});

const viewEntry: ViewSpec = {
  key_col: "partition_key",
  key_cell: "buyer",
  priority_col: "risk",
  optional_params: ["status_filter"],
  fence_cols: ["status", "json_state"],
  volatile_cols: ["ts"],
  secret_cols: ["secret_col"],
  root_only: false,
  columns: [
    { name: "partition_key", type: "string", field_class: "key" },
    { name: "status", type: "string", field_class: "identity" },
    { name: "json_state", type: "json", field_class: "semantic" },
    { name: "secret_col", type: "string", field_class: "secret" },
    { name: "ts", type: "int", field_class: "volatile" },
    { name: "noise_col", type: "string", field_class: "noise" },
  ],
};

const externalSpec: ExternalViewSpec = {
  provider: "graph",
  view: "impact",
  doc: "impact",
  taint_policy: "aggregate",
  sim_mock: [],
  params: objSchema({ root: strSchema }),
  row: objSchema({
    id: strSchema,
    depth: { kind: "primitive", primitive: "int", meta: {} },
    score: { kind: "primitive", primitive: "number", meta: { volatile: true } },
    flag: { kind: "primitive", primitive: "boolean", meta: { noise: true } },
    secret_note: { kind: "primitive", primitive: "string", meta: { secret: true } },
    state: { kind: "enum", values: ["a", "b"], meta: {} },
    level: { kind: "literal", value: 3, meta: {} },
    maybe: { kind: "optional", inner: strSchema, meta: {} },
    nick: { kind: "nullable", inner: strSchema, meta: {} },
    blob: { kind: "array", items: strSchema, meta: {} },
  }),
};

const registry = (over: Partial<RegistryJson> = {}): RegistryJson => ({
  bundle_sha256: "a".repeat(64),
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: DEFAULT_SYSTEM_BLOBS,
  cells: { order: cellEntry(), buyer: cellEntry({ doc: "Buyer.", summary: "Buyers", refs: [], outbound_edges: [] }) },
  views: { orders: viewEntry },
  resources: {
    api: {
      id: "api",
      http: {
        base_url_ref: "endpoint://api",
        auth: { type: "bearer", vault_ref: "vault://api_sk" },
        rate_limit: { calls_per_min: 1, calls_per_month: 2 },
      },
      operations: {},
      vault_refs: ["vault://api_sk"],
    },
  },
  external_views: { "graph.impact": externalSpec },
  ...over,
});

const journalRow = (over: Partial<JournalRow> = {}): JournalRow => ({
  seq: 1,
  turn_id: "turn_1",
  signal_id: "sig_1",
  corr_id: "corr_1",
  target: "order:o1.open",
  cell_type: "order",
  partition_key: "o1",
  scope_key: "tenant_a",
  permit_id: "perm_1",
  audit_meta_json: null,
  input_json: "{}",
  pre_state_json: null,
  prefetched_json: null,
  ctx_ts: 1,
  outcome: "committed",
  duration_ms: 3,
  attempts: 1,
  budget_spent: 1,
  error_code: null,
  state_diff_json: null,
  effects_json: "[]",
  logs_json: "[]",
  ingest_ts: 1,
  commit_seq: 1,
  state_epoch: 1,
  schema_ver: 2,
  taint: "clean",
  deleted_at: null,
  post_state_zst: null,
  ...over,
});

describe("archive + bundle dir cores", () => {
  test("validateBundleExportFilesCore accepts the closed file set, rejects escapes and gaps", () => {
    const files = {
      "registry.json": enc.encode("{}"),
      "contracts.d.ts": enc.encode("x"),
      "bundle.sig.json": enc.encode("{}"),
      "vault_refs.json": enc.encode("[]"),
      "cells/order.js": enc.encode("x"),
      "views/orders.sql": enc.encode("x"),
    };
    expect(validateBundleExportFilesCore(files)).toContain("cells/order.js");
    expect(BUNDLE_ENTRY_RE.test("order.js")).toBe(true);
    expect(BUNDLE_ENTRY_RE.test("../order.js")).toBe(false);
    expect(() => validateBundleExportFilesCore({ ...files, "evil.txt": enc.encode("x") })).toThrow(/disallowed bundle file/);
    expect(() => validateBundleExportFilesCore({ "registry.json": enc.encode("{}") })).toThrow(/missing registry/);
    const badBytes = { ...files };
    Reflect.set(badBytes, "registry.json", "nope");
    expect(() => validateBundleExportFilesCore(badBytes)).toThrow(/invalid bundle bytes/);
  });

  test("writeBundleExportFiles writes confined files; writeBundleFiles wraps fs errors", () => {
    const dir = tempRoot();
    writeBundleExportFiles(join(dir, "out"), {
      "registry.json": enc.encode("{}"),
      "contracts.d.ts": enc.encode("declare x"),
      "cells/order.js": enc.encode("export {}"),
    });
    expect(readFileSync(join(dir, "out", "cells", "order.js"), "utf8")).toBe("export {}");
    expect(() => writeBundleFiles(join(dir, "out2"), { "../escape.js": enc.encode("x") })).toThrow();
  });

  test("readLatestBundleSha is mtime-blind: single candidate only, ambiguous is null", () => {
    const dir = tempRoot();
    expect(readLatestBundleSha(join(dir, "missing"))).toBeNull();
    const bundles = join(dir, "bundles");
    mkdirSync(join(bundles, "not-a-sha"), { recursive: true });
    writeFileSync(join(bundles, "not-a-sha", "registry.json"), "{}");
    writeFileSync(join(bundles, "plain-file"), "x");
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    mkdirSync(join(bundles, shaA), { recursive: true });
    mkdirSync(join(bundles, shaB), { recursive: true });
    writeFileSync(join(bundles, shaA, "registry.json"), "{}");
    expect(readLatestBundleSha(bundles)).toBe(shaA);
    writeFileSync(join(bundles, shaB, "registry.json"), "{}");
    expect(readLatestBundleSha(bundles)).toBeNull();
    expect(
      wrapFsErr(null, "/nope", { missingCode: DiagCode.E_NEEDS_INPUT, missingMessage: "bundle file missing: /nope" }).message.length,
    ).toBeGreaterThan(0);
    expect(
      wrapFsErr(new Error("boom"), "/nope", { missingCode: DiagCode.E_NEEDS_INPUT, missingMessage: "bundle file missing: /nope" }).message
        .length,
    ).toBeGreaterThan(0);
  });

  test("readExportedBundleBytes rejects unexpected/disallowed entries and non-dirs", () => {
    const dir = tempRoot();
    expect(() => readExportedBundleBytes(join(dir, "missing"), () => true)).toThrow();
    const file = join(dir, "file");
    writeFileSync(file, "x");
    expect(() => readExportedBundleBytes(file, () => true)).toThrow(/bundle dir invalid/);
    const bundle = join(dir, "bundle");
    mkdirSync(join(bundle, "cells"), { recursive: true });
    writeFileSync(join(bundle, "registry.json"), "{}");
    writeFileSync(join(bundle, "cells", "order.js"), "x");
    const ok = readExportedBundleBytes(bundle, (name) => name.endsWith(".js"));
    expect(Object.keys(ok.files).sort()).toEqual(["cells/order.js", "registry.json"]);
    writeFileSync(join(bundle, "surprise.txt"), "x");
    expect(() => readExportedBundleBytes(bundle, () => true)).toThrow(/unexpected bundle entry/);
    rmSync(join(bundle, "surprise.txt"));
    writeFileSync(join(bundle, "cells", "notes.txt"), "x");
    expect(() => readExportedBundleBytes(bundle, () => true)).toThrow(/disallowed bundle entry/);
    expect(() => readExportedBundleDir(bundle, () => true, { stateDir: dir, runtimeEnv: "dev" })).toThrow();
    const empty = join(dir, "empty");
    mkdirSync(empty);
    expect(() => readExportedBundleDir(empty, () => true, { stateDir: dir, runtimeEnv: "dev" })).toThrow(/bundle missing registry\.json/);
  });
});

describe("caps projection cores", () => {
  test("projectServersCore status ladder", () => {
    const servers = projectServersCore(
      [
        {
          id: "a",
          status: "up",
          ok: true,
          high_water_commit_seq: 9,
          lag_commit_seq: 1,
          quarantined_count: 0,
          degraded: false,
          rebuilding: false,
        },
        {
          id: "b",
          status: "rebuilding",
          ok: true,
          high_water_commit_seq: 0,
          lag_commit_seq: 10,
          quarantined_count: 0,
          degraded: false,
          rebuilding: true,
        },
        {
          id: "c",
          status: "degraded",
          ok: true,
          high_water_commit_seq: 0,
          lag_commit_seq: 10,
          quarantined_count: 0,
          degraded: true,
          rebuilding: false,
        },
        { id: "d", status: "down", ok: false, high_water_commit_seq: 0, quarantined_count: 3 },
      ],
      10,
    );
    expect(servers.map((s) => s.status)).toEqual(["up", "rebuilding", "degraded", "down"]);
    expect(servers[0]?.lag_commit_seq).toBe(1);
    expect(servers[3]?.degraded).toBe(true);
  });

  test("summarizeCoverage covers right, taint, and scope misses", () => {
    const permit = {
      id: "p1",
      principal: "agent" as const,
      taint: "untrusted" as const,
      scope_key: "tenant_b",
      rights: ["emit:order.open"],
    };
    const match = (rights: readonly string[], req: string): boolean => rights.includes(req) || rights.includes("*");
    const cov = summarizeCoverage(permit, "order", cellEntry(), match, "tenant_a");
    expect(cov.total).toBe(2);
    expect(cov.missing.map((m) => m.missing_right)).toContain("taint:clean");
    expect(cov.missing.map((m) => m.missing_right)).toContain("approve:order.gate");
    const clean = summarizeCoverage({ ...permit, taint: "clean", rights: ["*"] }, "order", cellEntry(), match, "tenant_a");
    expect(clean.missing[0]?.missing_right).toBe("scope:tenant_a");
    const root = summarizeCoverage({ ...permit, taint: "clean", scope_key: "*", rights: ["*"] }, "order", cellEntry(), match, "*");
    expect(root.covered).toEqual(["open", "approve"]);
    expect(root.perMessage["open"]?.covered).toBe(true);
  });

  test("projectCaps slices, attention-filters, limits, and summarizes long docs", () => {
    const longDoc = `${"word ".repeat(80)}end.`;
    const reg = registry({
      cells: {
        order: cellEntry({ doc: longDoc }),
        buyer: cellEntry({ summary: "Buyers", retired: true }),
        zeta: cellEntry({ doc: "Zeta cell" }),
      },
    });
    const permit = { id: "p1", principal: "human" as const, taint: "clean" as const, scope_key: "*", rights: ["*"] };
    const caps = projectCaps({
      registry: reg,
      permit,
      liveCells: [
        { cellType: "order", rows: 4, statusCounts: { awaiting_approval: 2, active: 2 }, quarantined: 1, dlq: 1 },
        { cellType: "buyer", rows: 1, statusCounts: {}, quarantined: 0, dlq: 0 },
      ],
      ambiguousByResource: { api: 2 },
      pendingApplies: [],
      servers: [{ id: "io", status: "up", lag_commit_seq: 0, quarantined_count: 0, degraded: false }],
      opts: { attentionOnly: false, slice: "order", sessionId: "sess", scopeKey: "*", limit: 2 },
      matchRight: () => true,
    });
    expect(caps.session).toBe("sess");
    expect(caps.slice).toBe("order");
    expect(caps.cells_total).toBe(3);
    expect(caps.has_more).toBe(true);
    expect(caps.cells[0]?.in_slice).toBe(true);
    expect(caps.cells.find((c) => c.id === "order")?.summary.endsWith("...")).toBe(true);
    expect(caps.resources[0]?.ambiguous).toBe(2);
    expect(caps.servers.map((s) => s.id)).toEqual(["io"]);
    const attention = projectCaps({
      registry: reg,
      permit,
      liveCells: [{ cellType: "order", rows: 4, statusCounts: { awaiting_approval: 1 }, quarantined: 0, dlq: 0 }],
      ambiguousByResource: {},
      pendingApplies: [],
      servers: [],
      opts: { attentionOnly: true },
      matchRight: () => true,
    });
    expect(attention.cells.map((c) => c.id)).toEqual(["order"]);
    expect(attention.resources).toEqual([]);
    const empty = projectCaps({
      registry: null,
      permit,
      liveCells: [],
      ambiguousByResource: {},
      pendingApplies: [],
      servers: [],
      opts: { attentionOnly: false },
      matchRight: () => false,
    });
    expect(empty.cells).toEqual([]);
    expect(empty.views).toEqual([]);
  });

  test("projectDrift reports added/removed/changed across kinds", () => {
    const active = registry();
    const openMessage = cellEntry().messages["open"];
    if (openMessage === undefined) throw new Error("open message missing");
    const candidate = registry({
      cells: {
        order: cellEntry({ schema_ver: 3, messages: { open: openMessage }, fixtures: [] }),
        fresh: cellEntry(),
      },
      views: { orders: { ...viewEntry, key_col: "id" }, extra_view: viewEntry },
      resources: {},
    });
    const drift = projectDrift(candidate, active);
    expect(drift.find((d) => d.id === "order")?.detail).toContain("v2 → v3");
    expect(drift.find((d) => d.id === "fresh")?.change).toBe("added");
    expect(drift.find((d) => d.id === "buyer")?.change).toBe("removed");
    expect(drift.find((d) => d.id === "orders")?.change).toBe("changed");
    expect(drift.find((d) => d.id === "extra_view")?.change).toBe("added");
    expect(drift.find((d) => d.id === "api")?.change).toBe("removed");
    expect(projectDrift(active, active)).toEqual([]);
    expect(projectDrift(null, null)).toEqual([]);
    const docOnly = projectDrift(registry({ cells: { order: cellEntry({ doc: "Changed doc." }), buyer: cellEntry() } }), active);
    expect(docOnly.find((d) => d.id === "order")?.detail).toBe("modified");
  });

  test("toCapsSyncEntitiesCore projects every entity kind", () => {
    const entities = toCapsSyncEntitiesCore({
      attention_only: false,
      cells: [
        {
          id: "order",
          schema_ver: 2,
          summary: "Orders",
          retired: false,
          rows: 3,
          status_counts: { awaiting_approval: 1 },
          quarantined: 1,
          dlq: 0,
          can_invoke: { covered: 1, total: 2 },
          in_slice: true,
        },
      ],
      cells_total: 1,
      has_more: false,
      views: ["orders"],
      resources: [{ id: "api", ops_count: 2, ambiguous: 1 }],
      servers: [{ id: "io", status: "degraded", lag_commit_seq: 2, quarantined_count: 1, degraded: true }],
      pending_applies: [
        {
          id: "pend_1",
          root_id: "root",
          bundle_sha256: "a".repeat(64),
          base_bundle_sha: null,
          env: "dev",
          change_class: "additive_surface",
          proposed_by: "perm_1",
          created_at: 1,
          status: "pending",
        },
      ],
    });
    expect(entities.map((e) => e["kind"])).toEqual(["cell", "resource", "view", "pending_apply", "server"]);
    expect(entities[0]?.["can_invoke"]).toBe("1/2");
    expect(String(entities[4]?.["summary"])).toContain("degraded");
    expect(CAPS_VIEW_ENTRY.key_col).toBe("id");
    expect(
      toCapsSyncEntitiesCore({
        attention_only: true,
        cells: [],
        cells_total: 0,
        has_more: false,
        views: [],
        resources: [],
        pending_applies: [],
        servers: [],
      }),
    ).toEqual([]);
  });
});

describe("fence key + inspect cores", () => {
  const reg = registry();
  test("extractFenceTargetKeyCore via ref edge, partition fallback, non-cell passthrough", () => {
    expect(extractFenceTargetKeyCore("order:o1.open", { id: "o1", buyer_id: "b1" }, viewEntry, reg)).toBe("b1");
    expect(extractFenceTargetKeyCore("order:o1.open", { id: "o1", buyer_id: 7 }, viewEntry, reg)).toBe("7");
    expect(extractFenceTargetKeyCore("order:o1.open", { id: "o1" }, viewEntry, reg)).toBe("o1");
    expect(extractFenceTargetKeyCore("", {}, viewEntry, reg)).toBe("");
    expect(extractFenceTargetKeyCore("api.echo", {}, viewEntry, reg)).toBe("api.echo");
    expect(extractFenceTargetKeyCore("ghost:g1.open", {}, viewEntry, null)).toBe("g1");
    const selfKey = { ...viewEntry, key_cell: "order" };
    expect(extractFenceTargetKeyCore("order:o9.open", { buyer_id: "b1" }, selfKey, reg)).toBe("o9");
  });

  test("inspect target resolution ladders and invalid prefixes", () => {
    expect(resolveStaticInspectTargetCore("inbox", reg)).toEqual({ kind: "view", viewId: "inbox", params: {} });
    expect(resolveStaticInspectTargetCore("pending_applies", reg)).toEqual({
      kind: "view",
      viewId: "pending_applies",
      params: { status: "pending" },
    });
    expect(resolveStaticInspectTargetCore("view:orders", reg)).toEqual({ kind: "view_meta", viewId: "orders" });
    expect(resolveStaticInspectTargetCore("resource:api", reg)).toEqual({ kind: "resource_meta", resourceId: "api" });
    expect(resolveStaticInspectTargetCore("perm_abc", reg)).toEqual({ kind: "permit", permitId: "perm_abc" });
    expect(resolveStaticInspectTargetCore("session:s1", reg)).toEqual({ kind: "session", sessionId: "s1" });
    expect(resolveStaticInspectTargetCore("order", reg)).toEqual({ kind: "cell", cellId: "order" });
    expect(resolveStaticInspectTargetCore("order:o1", reg)).toEqual({
      kind: "view",
      viewId: "cell_state",
      params: { cell_type: "order", partition_key: "o1" },
    });
    expect(resolveStaticInspectTargetCore("mystery", reg)).toBeNull();
    expect(resolveStaticInspectTargetCore("order:o1", null)).toBeNull();
    expect(() => resolveStaticInspectTargetCore("view:Bad Id", reg)).toThrow(/invalid inspect target/);
    expect(() => resolveStaticInspectTargetCore("session:", reg)).toThrow(/invalid inspect target/);
    expect(() => resolveStaticInspectTargetCore("perm_!", reg)).toThrow(/invalid inspect target/);
    expect(resolveInspectTargetCore("turn_1", reg, true, false)).toEqual({ kind: "turn", turnId: "turn_1" });
    expect(resolveInspectTargetCore("corr_1", reg, false, true)).toEqual({ kind: "corr", corrId: "corr_1" });
    expect(resolveInspectTargetCore("order", reg, false, false)).toEqual({ kind: "cell", cellId: "order" });
    expect(() => resolveInspectTargetCore("mystery", reg, false, false)).toThrow(/unknown inspect target/);
  });

  test("projectInspectCell handles, observed transitions, live counts, unknown cell", () => {
    const cov = summarizeCoverage(
      { id: "p1", principal: "agent", taint: "untrusted", scope_key: "*", rights: ["emit:order.open"] },
      "order",
      cellEntry(),
      (rights, req) => rights.includes(req),
    );
    const projected = projectInspectCell({
      registry: reg,
      cellId: "order",
      permitId: "perm_1",
      cov,
      live: { cellType: "order", rows: 3, statusCounts: { awaiting_approval: 1 }, quarantined: 0, dlq: 1 },
      observed: [{ message: "open", fromStatus: "null", toStatus: "awaiting_approval", count: 2 }],
    });
    expect(projected.handles.find((h) => h.msg === "approve")?.missing_right).toBe("approve:order.gate");
    expect(projected.handles.find((h) => h.msg === "open")?.transitions[0]?.observed).toBe(2);
    expect(projected.live.rows).toBe(3);
    expect(projected.transitions_applicable).toBe(true);
    const bare = projectInspectCell({ registry: reg, cellId: "buyer", permitId: "perm_1", cov, live: undefined, observed: [] });
    expect(bare.live.rows).toBe(0);
    expect(() => projectInspectCell({ registry: reg, cellId: "ghost", permitId: "p", cov, live: undefined, observed: [] })).toThrow(
      /unknown cell/,
    );
  });

  test("projectInspectTurn remedy per error code", () => {
    const permit = {
      id: "perm_1",
      principal: "agent" as const,
      scope_key: "tenant_a",
      taint: "clean" as const,
      rights: ["view:orders"],
      turn_budget: 5,
      root_id: "root_1",
      paused_until: null,
      expires_at: null,
      grantor_id: null,
      webhook_resource: null,
      created_at: 1,
      revoked_at: null,
    };
    const denied = projectInspectTurn(
      journalRow({ outcome: "denied", error_code: DiagCode.E_PERMISSION_DENIED, target: "order:o1.approve" }),
      reg,
      permit,
    );
    expect(denied.required_right).toBe("approve:order.gate");
    expect(denied.held_rights).toEqual(["view:orders"]);
    expect(denied.next_command).toContain("--scope-key tenant_a");
    const codes: Array<[string, string]> = [
      [DiagCode.E_TAINT_REJECTED, "untrusted"],
      [DiagCode.E_BUDGET_EXHAUSTED, "budget exhausted"],
      [DiagCode.E_STALE_FENCE, "fence drifted"],
      [DiagCode.E_CAS_DRIFT, "fence drifted"],
      [DiagCode.E_SCOPE_DENIED, "scope tenant_a denied"],
      [DiagCode.E_PERMISSION_DENIED, "missing required right"],
      [DiagCode.E_IO_AMBIGUOUS, "reconcile ambiguous"],
      [DiagCode.E_MISSING_SECRET, "vault secret"],
      [DiagCode.E_APPROVAL_REQUIRED, "human approval"],
      [DiagCode.E_WAIT_PARKED, "parked"],
      ["E_CUSTOM", "E_CUSTOM"],
    ];
    for (const [code, needle] of codes) {
      const projected = projectInspectTurn(journalRow({ outcome: "denied", error_code: code, target: "order:o1.open" }), null);
      expect(projected.remedy).toContain(needle);
    }
    const ok = projectInspectTurn(journalRow({ cell_type: "", target: "weird" }), null);
    expect(ok.next_command).toBe("capcli status --caps");
  });

  test("corr / permit / resource / session / dry-run projections", () => {
    const corr = projectInspectCorr("corr_1", [journalRow()], reg, [
      { signalId: "sig_2", target: "order:o1.open", status: "queued", attempts: 0, deliverAt: 1, leasedUntil: null },
      { signalId: "sig_3", target: "order:o1.open", status: "done", attempts: 1, deliverAt: 1, leasedUntil: null },
    ]);
    expect(corr.turns).toHaveLength(1);
    expect(corr.pending_signals).toHaveLength(1);
    const permitSummary = {
      id: "perm_1",
      principal: "agent" as const,
      scope_key: "*",
      taint: "clean" as const,
      rights: ["*"],
      turn_budget: 5,
      root_id: "root_1",
      paused_until: null,
      expires_at: null,
      grantor_id: null,
      webhook_resource: null,
      created_at: 1,
      revoked_at: null,
    };
    expect(projectInspectPermit(permitSummary).permit.id).toBe("perm_1");
    const apiResource = reg.resources["api"];
    if (apiResource === undefined) throw new Error("api resource missing");
    const resource = projectInspectResource(apiResource, 2);
    expect(resource.resource_id).toBe("api");
    expect(resource.live.ambiguous).toBe(2);
    expect(resource.static.has_webhook).toBe(false);
    const session = projectSessionSummary(
      "s1",
      [journalRow(), journalRow({ turn_id: "t2", outcome: "denied", error_code: DiagCode.E_IO_AMBIGUOUS })],
      reg,
    );
    expect(session.outcomes["committed"]).toBe(1);
    expect(session.last_error).toBe(DiagCode.E_IO_AMBIGUOUS);
    expect(projectSessionSummary("s2", [], null).last_turn_id).toBeNull();
    const fixture = cellEntry().fixtures[0];
    if (fixture === undefined) throw new Error("fixture missing");
    const outcome = {
      pre_state: null,
      pre_state_source: "fixture" as const,
      pre_status: null,
      next_status: "awaiting_approval",
      effects: [{ kind: "Mutate" as const, mode: "set" as const, next_state: { id: "o1" } }],
      logs: [],
      would_deny: [],
      state_modified: false as const,
    };
    expect(projectDryRunMatch(fixture, outcome).match).toBe(true);
    const drift = projectDryRunMatch(fixture, { ...outcome, effects: [] });
    expect(drift.match).toBe(false);
    if (!drift.match) expect(drift.drift.expected).toEqual(["Mutate"]);
  });
});

describe("jcs payload + surface policy cores", () => {
  test("jcs object, frame meta, cursor footer, boundary pagination", () => {
    expect(toJcsObjectCore({ a: 1, skip: undefined })).toEqual({ a: 1 });
    const framed = withFrameMetaCore('{"entities":[{"id":"o1"}],"items":null}', "orders", { has_more: true, next_cursor: "c2" });
    expect(framed).toContain('"view":"orders"');
    expect(withFrameMetaCore('{"entities":[]}', "orders", { has_more: false, next_cursor: null })).toContain('"items":[]');
    expect(withFrameMetaCore("{bad", "orders", { has_more: false, next_cursor: null })).toBe("{bad");
    expect(withFrameMetaCore("[1]", "orders", { has_more: false, next_cursor: null })).toBe("[1]");
    expect(withCursorFooterCore("rows", { has_more: true, next_cursor: "c2" })).toContain("next_cursor=c2");
    expect(withCursorFooterCore("rows", { has_more: false, next_cursor: null })).toBe("rows");
    expect(withCursorFooterCore("", { has_more: true, next_cursor: "c2" })).toBe("");
    const boundary = '{"entities":[{"partition_key":"o1","risk":5}],"boundary":{"has_more":true,"after":"o1"}}';
    expect(mergeBoundaryPaginationCore(boundary, { has_more: false, next_cursor: null }, "risk", "partition_key").next_cursor).toBe("5:o1");
    expect(mergeBoundaryPaginationCore(boundary, { has_more: false, next_cursor: null }).next_cursor).toBe("o1");
    expect(mergeBoundaryPaginationCore('{"boundary":{"has_more":true}}', { has_more: false, next_cursor: "keep" }).next_cursor).toBe(
      "keep",
    );
    expect(
      mergeBoundaryPaginationCore('{"boundary":{"has_more":false,"after":"x"}}', { has_more: false, next_cursor: null }).has_more,
    ).toBe(false);
    expect(mergeBoundaryPaginationCore("{bad", { has_more: true, next_cursor: "c" }).next_cursor).toBe("c");
    expect(mergeBoundaryPaginationCore("[1]", { has_more: true, next_cursor: "c" }).next_cursor).toBe("c");
  });

  test("turns limit, sync flags, inspect flags, slice, command spec, auth token, mirror uri", () => {
    expect(normalizeTurnsLimitCore(undefined)).toBeGreaterThan(0);
    expect(normalizeTurnsLimitCore(5)).toBe(5);
    expect(() => normalizeTurnsLimitCore(0)).toThrow();
    expect(() => assertSyncFlagsAllowedCore("status", {}, { format: "json", since: "tok" })).toThrow(/sync flags are invalid/);
    expect(() => assertSyncFlagsAllowedCore("status", { caps: true }, { format: "json", since: "tok" })).not.toThrow();
    expect(() => assertSyncFlagsAllowedCore("query", {}, { format: "json", since: "tok" })).not.toThrow();
    expect(() => assertSyncFlagsAllowedCore("inspect", { turns: true }, { format: "json", since: "tok" }, "cell")).not.toThrow();
    expect(() => assertSyncFlagsAllowedCore("emit", {}, { format: "json", ifState: "tok" })).not.toThrow();
    expect(() => assertSyncFlagsAllowedCore("query", {}, { format: "json", ifState: "tok" })).toThrow(/--if-state is invalid/);
    expect(() => assertInspectFlagApplicabilityCore("view", { for_permit: "perm_1" })).toThrow(/only valid on inspect <cell>/);
    expect(() => assertInspectFlagApplicabilityCore("cell", { for_permit: "perm_1", turns: true })).toThrow(/invalid with --turns/);
    expect(() => assertInspectFlagApplicabilityCore("view", { turns: true })).toThrow(/--turns is invalid/);
    expect(() => assertInspectFlagApplicabilityCore("cell", { within: "1h" })).toThrow(/require --turns/);
    expect(() => assertInspectFlagApplicabilityCore("cell", { turns: true, within: "1h" }, { format: "json" })).not.toThrow();
    expect(() => assertKnownSlice(new Set(["order"]), "order")).not.toThrow();
    expect(() => assertKnownSlice(new Set(["order"]), "")).not.toThrow();
    expect(() => assertKnownSlice(new Set(["order"]), "ghost")).toThrow(/unknown --slice cell/);
    expect(resolveTransportCommandSpecCore("status").verb).toBe("status");
    expect(() => resolveTransportCommandSpecCore("frobnicate")).toThrow(/unsupported transport command/);
    expect(() => resolveTransportCommandSpecCore("init")).toThrow(/unsupported transport command/);
    expect(resolveTransportAuthTokenCore(true, "Bearer abc", "opt", "deps")).toBe("abc");
    expect(resolveTransportAuthTokenCore(false, undefined, undefined, "deps")).toBe("deps");
    expect(resolveTransportAuthTokenCore(true, undefined, undefined, "deps")).toBeUndefined();
    expect(resolveTransportAuthTokenCore(true, undefined, "opt", "deps")).toBe("opt");
    expect(resolveMirrorUriCore("s3://bucket/p", undefined, null)).toBe("s3://bucket/p");
    expect(resolveMirrorUriCore(undefined, "s3://env/p", null)).toBe("s3://env/p");
    expect(resolveMirrorUriCore(undefined, undefined, JSON.stringify({ instance_id: "i", mirror: "s3://root/p" }))).toBe("s3://root/p");
    expect(resolveMirrorUriCore(undefined, undefined, null)).toBeUndefined();
    expect(resolveMirrorUriCore("none", undefined, null)).toBeUndefined();
    expect(() => resolveMirrorUriCore(undefined, "", null)).toThrow(/CAPCLI_MIRROR is empty/);
    const outcome = okTransportOutcomeCore(
      { ok: true, verb: "status", stateModified: false, data: {}, nextCommand: "capcli status" },
      { verb: "status", positional: [], options: {} },
      false,
    );
    expect(outcome.kind).toBe("ok");
  });
});

describe("sync scope meta + entity policy cores", () => {
  test("authz identity, query filters, scope params, known fields", () => {
    expect(buildAuthzIdentityCore("perm_1", "tenant_a")).toEqual({ principal: "perm_1", scope: "tenant_a" });
    expect(buildAuthzIdentityKeyCore("perm_1", "tenant_a")).toBe("perm_1:tenant_a");
    expect(buildQueryFiltersCore("orders", "tenant_a", { status: "open" })).toEqual({
      view: "orders",
      scope_key: "tenant_a",
      params: { status: "open" },
    });
    expect(buildQueryFiltersCore("orders", "tenant_a")).toEqual({ view: "orders", scope_key: "tenant_a", params: {} });
    expect(mergeKnownFieldsCore({ a: ["x"] }, ["b", ["y"]])).toEqual({ a: ["x"], b: ["y"] });
    expect(mergeKnownFieldsCore({ a: ["x"] }, undefined)).toEqual({ a: ["x"] });
    expect(mergeKnownFieldsCore(undefined, undefined)).toBeUndefined();
  });

  test("parseScopeMetadataCore + prefix hit resolution", async () => {
    expect(parseScopeMetadataCore(null)).toBeNull();
    expect(parseScopeMetadataCore("{bad")).toBeNull();
    expect(parseScopeMetadataCore("[1]")).toBeNull();
    expect(parseScopeMetadataCore('{"scope":"s"}')).toBeNull();
    const meta = parseScopeMetadataCore(
      JSON.stringify({
        scope: "scope1",
        command: "query",
        authz_identity: "perm_1:tenant_a",
        schema_hash: "hash",
        canonical_filters: { params: { status: "open" } },
        known_fields: { digest1: ["id", 3] },
        issued_views: "junk",
      }),
    );
    expect(meta?.scope).toBe("scope1");
    expect(meta?.known_fields?.["digest1"]).toEqual(["id"]);
    expect(meta !== null && extractScopeParamsCore(meta)).toEqual({ status: "open" });
    expect(
      extractScopeParamsCore({ scope: "s", command: "query", canonical_filters: null, authz_identity: "a", schema_hash: "h" }),
    ).toEqual({});
    const cacheDir = tempRoot();
    const cache = await openSyncCacheDb(buildSyncDbConfig(cacheDir));
    try {
      const meta = (scope: string) => ({
        scope,
        command: "query",
        canonical_filters: null,
        authz_identity: "perm_1:tenant_a",
        schema_hash: "hash",
      });
      const record = (scope: string, stateDigest: string, cas: string) => ({
        scope,
        state_digest: stateDigest,
        cas,
        entities: [],
        read_epoch: 1,
        bundle_sha: "sha1",
      });
      cache.putState(meta("scope_aaa"), record("scope_aaa", "state_111", "cas1"));
      cache.putState(meta("scope_aab"), record("scope_aab", "state_112", "cas2"));
      expect(cache.getBaseline("scope_aaa", "state_111")?.cas).toBe("cas1");
      expect(cache.getBaseline("scope_zzz", "state_111")).toBeNull();
      expect(cache.getBaseline("scope_aaa", "state_999")).toBeNull();
      expect(() => cache.getBaseline("scope_aa", "state_11")).toThrow(/ambiguous baseline scope/);
      cache.putState(meta("scope_aaa"), record("scope_aaa", "state_112", "cas3"));
      expect(() => cache.getBaseline("scope_aaa", "state_11")).toThrow(/ambiguous baseline state/);
      expect(cache.getScopeMeta("scope_aab")?.scope).toBe("scope_aab");
      expect(cache.getScopeMeta("scope_zzz")).toBeNull();
      expect(() => cache.getScopeMeta("scope_aa")).toThrow(/ambiguous scope prefix/);
    } finally {
      cache.close();
    }
  });

  test("entity policy compile, fence cols, registered + external resolution", () => {
    const policy = compileEntityPolicyConfigCore(viewEntry);
    expect(policy.key).toBe("partition_key");
    expect(policy.secret).toContain("secret_col");
    expect(policy.volatile).toContain("ts");
    expect(policy.noise).toContain("noise_col");
    expect(scalarFenceColsCore(viewEntry)).toEqual(["status"]);
    expect(mergeFenceFieldsCore(["status"], viewEntry)).toEqual(["status"]);
    expect(mergeFenceFieldsCore(undefined, viewEntry)).toBeUndefined();
    expect(resolveRegisteredViewEntryCore(registry(), "orders").key_col).toBe("partition_key");
    expect(resolveRegisteredViewEntryCore(null, "inbox").key_col).toBe("id");
    expect(() => resolveRegisteredViewEntryCore(null, "orders")).toThrow();
    expect(() => resolveRegisteredViewEntryCore(registry(), "ghost")).toThrow(/unknown view/);
    expect(parseExternalViewTargetCore("graph.impact")).toEqual({ provider: "graph", view: "impact" });
    expect(parseExternalViewTargetCore("orders")).toBeUndefined();
    expect(resolveExternalViewSpecCore(registry(), "graph.impact").provider).toBe("graph");
    expect(() => resolveExternalViewSpecCore(null, "graph.impact")).toThrow();
    expect(() => resolveExternalViewSpecCore(registry(), "graph.nope")).toThrow(/unknown external view/);
    const entry = externalViewEntryCore(externalSpec);
    expect(entry.key_col).toBe("id");
    expect(entry.columns.find((c) => c.name === "secret_note")?.field_class).toBe("secret");
    expect(entry.columns.find((c) => c.name === "nick")?.nullable).toBe(true);
    expect(entry.columns.find((c) => c.name === "blob")?.type).toBe("json");
    expect(entry.columns.find((c) => c.name === "depth")?.type).toBe("int");
    expect(entry.columns.find((c) => c.name === "level")?.type).toBe("int");
    const bare = externalViewEntryCore({ ...externalSpec, row: strSchema, params: strSchema });
    expect(bare.columns).toHaveLength(1);
  });

  test("buildSyncScopeMeta / saveSyncState / isStaleBaseline with a fake session", () => {
    const put: unknown[] = [];
    const session: SyncSession = {
      protocolVer: 1,
      principal: "perm_1",
      scopeKey: "tenant_a",
      crypto: { hmac: (value: string): string => `sig:${value}` },
      syncDb: {
        consumeRebuildOutcome: (): null => null,
        hmacKey: (): string => "key",
        getBaseline: (): null => null,
        getScopeMeta: (): null => null,
        putState: (meta: unknown, record: unknown): void => {
          put.push(meta, record);
        },
        close: (): void => undefined,
      },
      active_bundle_sha: "sha1",
    };
    const meta = buildSyncScopeMeta({ session, entry: viewEntry, viewId: "orders", params: { status: "open" } });
    expect(meta.viewId).toBe("orders");
    expect(meta.scope.length).toBeGreaterThan(0);
    saveSyncState({
      session,
      scopeMeta: {
        scope: meta.scope,
        command: "query",
        canonical_filters: { params: {} },
        authz_identity: "perm_1:tenant_a",
        schema_hash: "hash",
        known_fields: { d1: ["id"] },
      },
      fieldsEntry: ["d2", ["status"]],
      state_digest: "digest",
      cas: "cas",
      entities: [{ id: "o1" }],
      read_epoch: 3,
    });
    expect(put).toHaveLength(2);
    const record = { scope: "s", state_digest: "d", cas: "c", entities: [], read_epoch: 1, bundle_sha: "sha1" };
    expect(isStaleBaseline(record, "sha1")).toBe(false);
    expect(isStaleBaseline(record, "sha2")).toBe(true);
  });
});

describe("metrics, receipt, scaffold, help, default views", () => {
  test("attention snapshot + prometheus rendering", () => {
    const snapshot = projectAttentionSnapshot({ quarantinedCells: 2, dlqDepth: 1, ambiguousIo: 3, statusCells: 4 });
    expect(snapshot).toEqual({ quarantined: 2, dlq: 1, ambiguous_io: 3, awaiting_approval: 4 });
    const text = renderPrometheusMetrics({
      quarantinedCells: 2,
      dlqDepth: 1,
      ambiguousIo: 3,
      walBytes: 100,
      freeDiskPct: 55,
      secretLeaks: 0,
    });
    expect(text).toContain("capcli_quarantined_cells 2");
    expect(text).toContain("capcli_secret_leaks 0");
  });

  test("snapshot sha + receipt out result branches", () => {
    expect(computeSnapshotSha("orders", [{ id: "o1" }], (text) => `sha(${text})`)).toContain("orders");
    const result: VerbResult = {
      ok: true,
      verb: "query",
      stateModified: false,
      data: { rows: 1 },
      nextCommand: "capcli query",
      syncFrame: { kind: "snapshot", token: "tok", text: "rows", json: "{}" },
    };
    const receipt = receiptOutResult(result, { out: "out.json" }, false);
    expect(receipt.data).toEqual({ out: "out.json" });
    expect(receipt.syncFrame?.token).toBe("tok");
    expect(receipt.syncFrame?.text).toContain("out.json");
    expect(receiptOutResult(result, { out: "out.json" }, true)).toBe(result);
    expect(receiptOutResult(result, {}, false)).toBe(result);
    const failedResult: VerbResult = {
      ...result,
      ok: false,
      failure: { code: DiagCode.E_CONTRACT_VIOLATION, exitCode: 1, remedy: "bad query", nextCommand: "capcli query" },
    };
    expect(receiptOutResult(failedResult, { out: "out.json" }, false).ok).toBe(false);
  });

  test("scaffold renderers cover prod/dev, targets, corr replay", () => {
    expect(renderRootConfig("inst_1")).toContain("inst_1");
    expect(renderRootConfig("inst_1", "s3://b/p", "https://x")).toContain("s3://b/p");
    expect(renderWorkspaceManifest()).toContain("capcli_version");
    expect(renderWorktreeTsconfig()).toContain("compilerOptions");
    expect(renderInstanceConfig("prod")).toContain("isolated");
    expect(renderInstanceConfig("dev")).toContain("embedded");
    expect(renderScaffoldTarget("cell", "draft")).toContain("draft");
    expect(renderScaffoldTarget("view", "draft")).toContain("SELECT");
    expect(renderScaffoldTarget("scenario", "draft")).toContain("scenario");
    for (const kind of ["fixture", "mock", "cell", "scenario"] as const) {
      expect(renderScaffoldFromCorr({ id: "o1" }, kind, "replay1", ["Mutate"])).toContain("replay1");
    }
  });

  test("help text + paged help offsets and budgets", () => {
    expect(renderHelpTextCore({ verb: "status" })).toContain("capcli status");
    expect(renderHelpTextCore({ verb: "emit" })).toContain("Usage: capcli emit");
    const page = buildPagedHelpResult("emit", { format: "json", budget: 40 });
    expect(Number(page.data["help_total_lines"])).toBeGreaterThan(1);
    const tail = buildPagedHelpResult("emit", { format: "json", after: "2" });
    expect(tail.data["help_offset"]).toBe(2);
    expect(() => buildPagedHelpResult("emit", { format: "json", after: "nope" })).toThrow();
    expect(() => buildPagedHelpResult("emit", { format: "json", after: "9999" })).toThrow();
  });

  test("default view entries and sql for every id", () => {
    for (const id of ["inbox", "dlq", "quarantined", "ambiguous", "pending_applies", "cell_state", "turns", "subsequences"] as const) {
      expect(isDefaultViewIdCore(id)).toBe(true);
      expect(getDefaultViewEntryCore(id).columns.length).toBeGreaterThan(0);
      expect(getDefaultViewsSqlCore()[id]).toContain("SELECT");
    }
    expect(isDefaultViewIdCore("orders")).toBe(false);
    expect(getDefaultViewEntryCore("pending_applies").root_only).toBe(true);
  });

  test("skill sync/read + materialize worktree sdk + embedded assets dir", () => {
    const dir = tempRoot();
    expect(readSkillMdFile(dir)).toBeUndefined();
    syncSkillMd(dir);
    expect(readSkillMdFile(dir)).toContain("capcli");
    syncSkillMd(dir, registry());
    const sdkDir = join(dir, "sdk");
    materializeWorktreeSdk(sdkDir, "declare const x: number;");
    expect(existsSync(sdkDir)).toBe(true);
    expect(() => embeddedAssetsDir("definitely-missing-xyz")).toThrow(/surface assets missing/);
  });
});

describe("mirror controller/lock + dispatch timer", () => {
  test("mirror controller lease/failure/target lifecycle", () => {
    const prevKey = process.env["AWS_ACCESS_KEY_ID"];
    const prevSecret = process.env["AWS_SECRET_ACCESS_KEY"];
    process.env["AWS_ACCESS_KEY_ID"] = "test-key";
    process.env["AWS_SECRET_ACCESS_KEY"] = "test-secret";
    try {
      const lease: MirrorLease = {
        head: { epoch: 1, holder_id: "h1", gen: 1, wal_bytes: 0, base_key: "base", heartbeat_ts: Date.now() },
        etag: "etag-1",
      };
      const controller = createMirrorController(undefined);
      expect(controller.lease()).toBeUndefined();
      expect(controller.activeMirror("s3://b/p")).toBeUndefined();
      controller.adoptLease(undefined);
      controller.setLease(lease);
      expect(controller.lease()).toBe(lease);
      controller.adoptLease(undefined);
      expect(controller.lease()).toBe(lease);
      expect(controller.activeMirror("s3://b/p")?.lease).toBe(lease);
      expect(controller.activeMirror(undefined)).toBeUndefined();
      expect(controller.target("s3://b/p").config.uri).toBe("s3://b/p");
      const s3Deps = controller.s3Deps();
      expect(controller.s3Deps()).toBe(s3Deps);
      expect(controller.hasFatalFailure()).toBe(false);
      expect(isFatalMirrorFailure(undefined)).toBe(false);
      expect(isFatalMirrorFailure({ kind: "other", message: "boom" })).toBe(false);
      const fenced: CaughtFailure = {
        kind: "capcli",
        diagnostic: { code: DiagCode.E_MIRROR_FENCED, domain: "store", culprit: "engine", remedy: "fenced" },
        exitCode: 1,
      };
      expect(isFatalMirrorFailure(fenced)).toBe(true);
      controller.recordFailure(fenced);
      expect(controller.failure()).toBe(fenced);
      expect(controller.hasFatalFailure()).toBe(true);
      expect(createS3Deps().nowMs()).toBeGreaterThan(0);
    } finally {
      if (prevKey === undefined) Reflect.deleteProperty(process.env, "AWS_ACCESS_KEY_ID");
      else process.env["AWS_ACCESS_KEY_ID"] = prevKey;
      if (prevSecret === undefined) Reflect.deleteProperty(process.env, "AWS_SECRET_ACCESS_KEY");
      else process.env["AWS_SECRET_ACCESS_KEY"] = prevSecret;
    }
  });

  test("mirror lock serializes and survives errors; no-lease sync/flush are no-ops", async () => {
    const lock = createAsyncLock().run;
    const order: string[] = [];
    const first = lock(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push("first");
      return 1;
    });
    const second = lock(async () => {
      order.push("second");
      throw new Error("boom");
    });
    const third = lock(async () => {
      order.push("third");
      return 3;
    });
    expect(await first).toBe(1);
    await expect(second).rejects.toThrow("boom");
    expect(await third).toBe(3);
    expect(order).toEqual(["first", "second", "third"]);
    const controller = createMirrorController(undefined);
    const store = openEngineStore(join(tempRoot(), "capcli.db"), { kind: "bootstrap" });
    try {
      await syncMirrorOnCommit(store, undefined, controller, lock);
      await syncMirrorOnCommit(store, "s3://b/p", controller, lock, true);
      await flushMirrorOnStop(store, "s3://b/p", controller, lock);
    } finally {
      store.close();
    }
    const dir = tempRoot();
    expect(resolveWorkspaceMirror(dir)).toBeUndefined();
    writeFileSync(join(dir, ".capcli-root"), JSON.stringify({ instance_id: "i", mirror: "none" }));
    expect(resolveWorkspaceMirror(dir)).toBeUndefined();
    expect(resolveWorkspaceMirror(dir, "s3://bucket/prefix")).toBe("s3://bucket/prefix");
  });

  test("dispatch interval ticks, classifies errors, stops; scheduleAfterReply reports failures", async () => {
    let ticks = 0;
    const errors: unknown[] = [];
    const stop = startDispatchInterval(
      async () => {
        ticks++;
        if (ticks === 2) throw new Error("tick boom");
        return ticks;
      },
      5,
      (failure) => errors.push(failure),
    );
    const deadline = Date.now() + 3000;
    while (ticks < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    stop();
    expect(ticks).toBeGreaterThanOrEqual(3);
    expect(errors).toHaveLength(1);
    const stderr: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    type WriteFn = typeof process.stderr.write;
    const captureWrite: WriteFn = (
      chunk: string | Uint8Array,
      encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
      callback?: (err?: Error | null) => void,
    ): boolean => {
      stderr.push(String(chunk));
      const cb = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
      cb?.(null);
      return true;
    };
    process.stderr.write = captureWrite;
    try {
      scheduleAfterReply(() => {
        throw new Error("after reply boom");
      });
      scheduleAfterReply(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 30));
    } finally {
      process.stderr.write = original;
    }
    expect(stderr.join("")).toContain("after reply boom");
  });

  test("readPipedStdin returns null on tty or empty stdin without hanging", () => {
    let mode = 0;
    try {
      mode = fstatSync(0).mode;
    } catch {
      mode = 0;
    }
    const isFifo = (mode & 0o170000) === 0o010000;
    if (!isFifo) expect(readPipedStdin()).toBeNull();
  });
});
