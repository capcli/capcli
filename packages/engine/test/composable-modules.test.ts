import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CapcliDomainError,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type JcsObject,
  type RegistryJson,
  type ResolvedViewSpec,
  type SchemaNode,
  canonicalizeJcs,
} from "@capcli/protocol";
import { hmacSha256Hex } from "@capcli/runtime";
import {
  buildAdmissionContextCore,
  collectPreTurnDenialsCore,
  moduleTopicOfCore,
  privateModuleDenialCore,
  validateAdmissionChecks,
} from "../src/admit.core.js";
import { admitSignal, readTurnRows } from "../src/admit.wire.js";
import { insertSignalInTxn, repairQuarantinedCell } from "../src/cell.wire.js";
import { planTurnCommitCore } from "../src/dispatch.core.js";
import type { ClaimedTurnContext, EngineExecDeps, EngineStore, PermitRow, SignalRow, TurnRows } from "../src/engine.types.js";
import { evaluateDryRunWouldDenyCore } from "../src/exec.core.js";
import {
  assertEffectsModuleTargetsCore,
  assertPreTurnPermitCore,
  buildClaimedTurnContextCore,
  validateTurnOutputEffects,
} from "../src/exec.core.js";
import { initRuntimeMeta, openEngineStore } from "../src/instance.wire.js";
import { handleLogSnapshot } from "../src/log.wire.js";
import { grantPermit, revokePermitRow } from "../src/permit.wire.js";
import { parseRegistryJsonCore } from "../src/registry.core.js";
import { inImmediateTxn, withReadonlyViewDb } from "../src/store.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-composable-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const NOW = 10_000;
const SHA = "a".repeat(64);
const objSchema: SchemaNode = { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} };
const objSchemaJcs: JcsObject = { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} };
const CONFIG = JSON.stringify({
  env: "sim",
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
const DEPS: EngineExecDeps = { mode: "governance_snapshot", mirror: null, vaultScan: null, sqlViewQuery: null, requireVaultScan: false };

interface CellOpts {
  readonly module?: string;
  readonly visibility?: string;
  readonly meta?: JcsObject;
  readonly required_rights?: readonly string[];
  readonly prefetch?: JcsObject;
  readonly subscribes?: readonly string[];
}

const cellEntry = (opts: CellOpts): JcsObject => ({
  doc: "cell",
  ...(opts.module !== undefined ? { module: opts.module } : {}),
  ...(opts.visibility !== undefined ? { visibility: opts.visibility } : {}),
  ...(opts.meta !== undefined ? { meta: opts.meta } : {}),
  schema_ver: 1,
  concurrency: { mode: "singleton" },
  required_rights: [...(opts.required_rights ?? [])],
  ...(opts.prefetch !== undefined ? { prefetch: opts.prefetch } : {}),
  transitions: {},
  state_schema: null,
  messages: {
    go: { schema: objSchemaJcs, require_clean: false },
    done: { schema: objSchemaJcs, require_clean: false },
  },
  subscribes: Object.fromEntries((opts.subscribes ?? []).map((topic) => [topic, { schema: objSchemaJcs, require_clean: false }])),
});

const viewEntry = (): JcsObject => ({
  key_col: "id",
  optional_params: [],
  fence_cols: [],
  columns: [{ name: "id", type: "string", field_class: "key" }],
  sql: "SELECT id FROM cells",
  root_only: false,
});

const externalEntry = (provider: string, view: string): JcsObject => ({
  provider,
  view,
  doc: "external",
  taint_policy: "aggregate",
  params: objSchemaJcs,
  row: objSchemaJcs,
  sim_mock: [],
});

const registryObject = (): JcsObject => ({
  bundle_sha256: SHA,
  limits: { ...DEFAULT_SYSTEM_LIMITS },
  blobs: { ...DEFAULT_SYSTEM_BLOBS },
  cells: {
    root_cell: cellEntry({
      meta: { module: "kb" },
      required_rights: ["emit:kb__secret.go", "emit:topic.root_events", "emit:kb__public.go"],
      subscribes: ["topic.root_events"],
    }),
    kb__public: cellEntry({
      module: "kb",
      visibility: "public",
      meta: { module: "kb" },
      required_rights: ["emit:kb__secret.go", "emit:topic.kb__events", "emit:wf__secret.go", "io:probe.echo"],
      prefetch: { summary: { view_id: "kb__summary" } },
      subscribes: ["topic.kb__events"],
    }),
    kb__secret: cellEntry({
      module: "kb",
      visibility: "private",
      meta: { module: "wf" },
      required_rights: ["emit:kb__secret.go"],
      prefetch: { summary: { view_id: "kb__summary" } },
      subscribes: ["topic.kb__events"],
    }),
    wf__public: cellEntry({
      module: "wf",
      visibility: "public",
      meta: { module: "wf" },
      required_rights: ["emit:kb__secret.go", "emit:kb__public.go", "emit:topic.kb__events", "io:probe.echo"],
      prefetch: { open: { view_id: "kb__open" } },
      subscribes: ["topic.wf__events"],
    }),
    wf__secret: cellEntry({ module: "wf", visibility: "private", subscribes: ["topic.wf__events"] }),
  },
  views: {
    kb__summary: viewEntry(),
    kb__open: viewEntry(),
    root_view: viewEntry(),
  },
  external_views: {
    "kb__graph.impact": externalEntry("kb__graph", "impact"),
    "kb__graph.open": externalEntry("kb__graph", "open"),
  },
  resources: {
    probe: {
      id: "probe",
      http: {
        base_url_ref: "endpoint://probe_api",
        auth: { type: "hmac", vault_ref: "vault://probe/key" },
        rate_limit: { calls_per_min: 60, calls_per_month: 1000 },
      },
      operations: {
        echo: { method: "POST", path: "/echo", delivery: "idempotent", req: objSchemaJcs, res: objSchemaJcs, sim_mock: {} },
      },
      vault_refs: ["vault://probe/key"],
    },
  },
  modules: [
    {
      id: "kb",
      source: "modules/kb",
      sha256: SHA,
      exports: { cells: ["kb__public"], views: ["kb__open"], external_views: ["kb__graph.open"], resources: [] },
    },
    {
      id: "wf",
      source: "modules/wf",
      sha256: "b".repeat(64),
      exports: { cells: ["wf__public"], views: [], external_views: [], resources: [] },
    },
  ],
});

const registry = (): RegistryJson => parseRegistryJsonCore(canonicalizeJcs(registryObject()));

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? err.diagnostic.code : `RAW:${err instanceof Error ? err.message : String(err)}`;
  }
};
const culpritOf = (fn: () => unknown): string => {
  try {
    fn();
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? err.diagnostic.culprit : "RAW";
  }
};
const exitOf = (fn: () => unknown): number => {
  try {
    fn();
    return 0;
  } catch (err) {
    return err instanceof CapcliDomainError ? err.exit_code : -1;
  }
};

const signalRow = (over: Partial<SignalRow>): SignalRow => ({
  id: "sig_1",
  target: "kb__public.go",
  target_cell: null,
  partition_key: "_singleton",
  payload_ref: "{}",
  permit_id: "perm_1",
  root_id: "perm_root",
  scope_key: "tenant",
  corr_id: "corr_1",
  causation_id: null,
  cancel_key: null,
  deliver_at: NOW,
  idempotency_key: "idem_1",
  priority: "WORK",
  schema_ver: 1,
  precondition_json: null,
  taint: "untrusted",
  status: "leased",
  leased_until: null,
  attempts: 1,
  audit_meta_json: null,
  ...over,
});

const permitRow = (rights: readonly string[]): PermitRow => ({
  id: "perm_1",
  root_id: "perm_root",
  token_hash: "hash",
  principal: "human",
  taint: "clean",
  scope_key: "tenant",
  rights_json: canonicalizeJcs([...rights]),
  webhook_resource: null,
  turn_budget: 50,
  paused_until: null,
  expires_at: null,
  revoked_at: null,
});

const rawTurn = (caller_module?: string): TurnRows => ({
  cell: null,
  liveEpoch: 0,
  permit: permitRow(["*"]),
  rootPermit: { ...permitRow(["*"]), id: "perm_root", root_id: "perm_root" },
  corrTurnCount: 0,
  registryJson: null,
  caller_module,
});

const resolveViewDef =
  (reg: RegistryJson) =>
  (viewId: string): ResolvedViewSpec | null => {
    const def = reg.views[viewId];
    return def === undefined ? null : { id: viewId, sql: "SELECT id FROM cells", ...def };
  };

const ctxFor = (reg: RegistryJson, target: string, caller_module?: string): ClaimedTurnContext =>
  buildClaimedTurnContextCore(
    signalRow({ target }),
    reg,
    rawTurn(caller_module),
    { max_attempts: 3, max_call_egress_bytes: 65_536 },
    resolveViewDef(reg),
  );

const openSeededStore = (): EngineStore => {
  const store = openEngineStore(join(makeDir(), "private", "capcli.db"), { kind: "bootstrap" });
  initRuntimeMeta(store, "inst_composable", CONFIG);
  inImmediateTxn(store, (db) => {
    db.run(
      "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', ?)",
      [SHA, canonicalizeJcs(registryObject()), NOW],
    );
    db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [SHA]);
  });
  return store;
};

const grant = (store: EngineStore, rights: readonly string[]): string =>
  grantPermit(store, { root_id: "root", principal: "human", taint: "clean", scope_key: "tenant", rights: [...rights], turn_budget: 50 })
    .permit_id;

let admitSeq = 0;
const admitCode = async (
  store: EngineStore,
  permitId: string,
  target: string,
  opts?: { readonly scopeKey?: string; readonly callerModule?: string; readonly viewFence?: string },
): Promise<string> => {
  admitSeq += 1;
  const seq = admitSeq;
  try {
    await admitSignal(
      store,
      {
        target,
        payload: {},
        schema: objSchema,
        permit_id: permitId,
        signal_id: `sig_admit_${seq}`,
        corr_id: `corr_admit_${seq}`,
        taint: "clean",
        scope_key: opts?.scopeKey ?? "tenant",
        ...(opts?.viewFence !== undefined
          ? { precondition: { view_fence: { view_id: opts.viewFence, params: {}, expected_result_sha256: "b".repeat(64) } } }
          : {}),
      },
      NOW + seq,
      DEPS,
      opts?.callerModule,
    );
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? `${err.diagnostic.code}:${err.exit_code}` : "RAW";
  }
};

describe("registry module/visibility decode", () => {
  test("cell stamps preserved; views/external_views carry no stamps; modules[] is SSOT", () => {
    const reg = registry();
    expect(reg.cells["kb__secret"]?.module).toBe("kb");
    expect(reg.cells["kb__secret"]?.visibility).toBe("private");
    expect(reg.cells["kb__public"]?.visibility).toBe("public");
    expect(reg.cells["root_cell"]?.module).toBeUndefined();
    expect(reg.cells["root_cell"]?.visibility).toBeUndefined();
    expect(reg.views["kb__summary"]).not.toHaveProperty("module");
    expect(reg.external_views?.["kb__graph.impact"]).not.toHaveProperty("module");
    expect(reg.modules?.map((m) => m.id)).toEqual(["kb", "wf"]);
  });

  test("registry modules decode exact entries including resource-only module", () => {
    const kb = {
      id: "kb",
      source: "modules/kb",
      sha256: SHA,
      exports: { cells: ["kb__public"], views: ["kb__open"], external_views: ["kb__graph.open"], resources: [] },
    };
    const wf = {
      id: "wf",
      source: "modules/wf",
      sha256: "b".repeat(64),
      exports: { cells: ["wf__public"], views: [], external_views: [], resources: [] },
    };
    const res = {
      id: "res",
      source: "modules/res",
      sha256: "c".repeat(64),
      exports: { cells: [], views: [], external_views: [], resources: ["res__api"] },
    };
    const base: Record<string, unknown> = JSON.parse(JSON.stringify(registryObject()));
    const resources: Record<string, unknown> = JSON.parse(JSON.stringify(base["resources"]));
    const probe: Record<string, unknown> = JSON.parse(JSON.stringify(resources["probe"]));
    resources["res__api"] = { ...probe, id: "res__api" };
    const text = canonicalizeJcs(JSON.parse(JSON.stringify({ ...base, resources, modules: [kb, wf, res] })));
    const reg = parseRegistryJsonCore(text);
    expect(reg.modules).toEqual([kb, wf, res]);
    expect(reg.resources["res__api"]?.id).toBe("res__api");
    expect(registry().modules?.map((m) => m.id)).toEqual(["kb", "wf"]);
  });

  test("crafted registry modules fail closed: dup, bad sha, private source, visibility key, stamp mismatch", () => {
    const kb = {
      id: "kb",
      source: "modules/kb",
      sha256: SHA,
      exports: { cells: ["kb__public"], views: ["kb__open"], external_views: ["kb__graph.open"], resources: [] },
    };
    const wf = {
      id: "wf",
      source: "modules/wf",
      sha256: "b".repeat(64),
      exports: { cells: ["wf__public"], views: [], external_views: [], resources: [] },
    };
    const withModules = (modules: unknown): string => {
      const base: Record<string, unknown> = JSON.parse(JSON.stringify(registryObject()));
      return canonicalizeJcs(JSON.parse(JSON.stringify({ ...base, modules })));
    };
    const bad: readonly string[] = [
      withModules([kb, kb]),
      withModules([{ ...kb, sha256: "A".repeat(64) }, wf]),
      withModules([{ ...kb, sha256: "a".repeat(63) }, wf]),
      withModules([{ ...kb, source: "private/kb" }, wf]),
      withModules([{ ...kb, source: "modules/../kb" }, wf]),
      withModules([{ ...kb, visibility: "private" }, wf]),
      withModules([{ ...kb, exports: { ...kb.exports, topics: [] } }, wf]),
      withModules([kb]),
      withModules([]),
      withModules([{ ...kb, exports: { ...kb.exports, cells: [] } }, wf]),
      withModules([{ ...kb, exports: { ...kb.exports, cells: ["kb__public", "kb__secret"] } }, wf]),
      withModules("kb"),
      withModules(null),
    ];
    for (const text of bad) expect(codeOf(() => parseRegistryJsonCore(text))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(codeOf(() => parseRegistryJsonCore(withModules([kb, wf])))).toBe("NO_ERROR");
  });

  test("closed, paired, enum, prefix validation rejects spoofed stamps", () => {
    const mutate = (fn: (reg: Record<string, unknown>) => void): string => {
      const reg: Record<string, unknown> = JSON.parse(JSON.stringify(registryObject()));
      fn(reg);
      return canonicalizeJcs(JSON.parse(JSON.stringify(reg)));
    };
    const cellsOf = (reg: Record<string, unknown>): Record<string, Record<string, unknown>> => JSON.parse(JSON.stringify(reg["cells"]));
    const withCells = (fn: (cells: Record<string, Record<string, unknown>>) => void) => (reg: Record<string, unknown>) => {
      const cells = cellsOf(reg);
      fn(cells);
      reg["cells"] = cells;
    };
    const bad: readonly string[] = [
      mutate(
        withCells((cells) => {
          const cell = cells["kb__secret"];
          if (cell !== undefined) cell["visibility"] = "isolated";
        }),
      ),
      mutate(
        withCells((cells) => {
          const cell = cells["kb__secret"];
          if (cell !== undefined) Reflect.deleteProperty(cell, "visibility");
        }),
      ),
      mutate(
        withCells((cells) => {
          const cell = cells["kb__secret"];
          if (cell !== undefined) Reflect.deleteProperty(cell, "module");
        }),
      ),
      mutate(
        withCells((cells) => {
          const cell = cells["kb__secret"];
          if (cell !== undefined) cell["module"] = "wf";
        }),
      ),
      mutate(
        withCells((cells) => {
          const cell = cells["kb__secret"];
          if (cell !== undefined) cell["module"] = "kb__x";
        }),
      ),
      mutate(
        withCells((cells) => {
          const cell = cells["root_cell"];
          if (cell !== undefined) {
            cell["module"] = "kb";
            cell["visibility"] = "private";
          }
        }),
      ),
      mutate(
        withCells((cells) => {
          const cell = cells["kb__secret"];
          if (cell !== undefined) cell["modulee"] = "kb";
        }),
      ),
      mutate((reg) => {
        const views: Record<string, Record<string, unknown>> = JSON.parse(JSON.stringify(reg["views"]));
        const view = views["kb__summary"];
        if (view !== undefined) view["module"] = "wf";
        reg["views"] = views;
      }),
      mutate((reg) => {
        const ext: Record<string, Record<string, unknown>> = JSON.parse(JSON.stringify(reg["external_views"]));
        const spec = ext["kb__graph.impact"];
        if (spec !== undefined) spec["module"] = "wf";
        reg["external_views"] = ext;
      }),
      mutate((reg) => {
        const ext: Record<string, Record<string, unknown>> = JSON.parse(JSON.stringify(reg["external_views"]));
        const spec = ext["kb__graph.impact"];
        if (spec !== undefined) spec["visibility"] = "isolated";
        reg["external_views"] = ext;
      }),
    ];
    for (const text of bad) expect(codeOf(() => parseRegistryJsonCore(text))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });
});

describe("private module auth helper", () => {
  test("external and cross-module denied, intra and public allowed, meta never consulted", () => {
    const base = { entity: "kb__secret.go", target_module: "kb", visibility: "private" as const };
    expect(privateModuleDenialCore(base)?.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(privateModuleDenialCore({ ...base, caller_module: "wf" })?.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(privateModuleDenialCore({ ...base, caller_module: "kb" })).toBeNull();
    expect(privateModuleDenialCore({ ...base, visibility: "public" })).toBeNull();
    expect(privateModuleDenialCore({ entity: "root_cell.go" })).toBeNull();
    expect(privateModuleDenialCore({ entity: "x.go", visibility: "private", caller_module: "kb" })?.code).toBe(
      DiagCode.E_CONTRACT_VIOLATION,
    );
    const denial = privateModuleDenialCore(base);
    if (denial === null) throw new Error("expected denial");
    expect(denial.error.exit_code).toBe(1);
    expect(denial.error.diagnostic.culprit).toBe("caller");
  });

  test("module topic grammar", () => {
    expect(moduleTopicOfCore("topic.kb__events")).toBe("kb");
    expect(moduleTopicOfCore("topic.kb__events.created")).toBe("kb");
    expect(moduleTopicOfCore("topic.root_events")).toBeUndefined();
    expect(moduleTopicOfCore("topic.KB__events")).toBeUndefined();
    expect(moduleTopicOfCore("topic.kb__events__x")).toBeUndefined();
    expect(moduleTopicOfCore("kb__secret.go")).toBeUndefined();
  });
});

describe("admission private gate before rights and wildcards", () => {
  test("root, emit wildcard, explicit, and namespace wildcard permits all denied exit 1; no queued signal", async () => {
    const store = openSeededStore();
    try {
      for (const rights of [["*"], ["emit:*"], ["emit:kb__secret.go"], ["emit:kb__*"], ["emit:kb__secret.*"]]) {
        const permitId = grant(store, rights);
        expect(await admitCode(store, permitId, "kb__secret.go")).toBe(`${DiagCode.E_CONTRACT_VIOLATION}:1`);
      }
      const queued = withReadonlyViewDb(store, (db) => [
        ...db.all<{ target: string }>("SELECT target FROM signals WHERE status = 'queued'"),
      ]);
      expect(queued).toEqual([]);
      const denied = withReadonlyViewDb(store, (db) => [
        ...db.all<{ outcome: string; error_code: string }>("SELECT outcome, error_code FROM journal WHERE outcome = 'denied'"),
      ]);
      expect(denied).toHaveLength(5);
      expect(denied.every((row) => row.error_code === DiagCode.E_CONTRACT_VIOLATION)).toBe(true);
    } finally {
      store.close();
    }
  });

  test("public export obeys permit rights; meta module tag grants and denies nothing", async () => {
    const store = openSeededStore();
    try {
      const explicit = grant(store, ["emit:kb__public.go"]);
      expect(await admitCode(store, explicit, "kb__public.go")).toBe("NO_ERROR");
      const missing = grant(store, ["emit:root_cell.go"]);
      expect(await admitCode(store, missing, "kb__public.go")).toBe(`${DiagCode.E_PERMISSION_DENIED}:1`);
      const root = grant(store, ["*"]);
      expect(await admitCode(store, root, "kb__public.go")).toBe("NO_ERROR");
      expect(await admitCode(store, explicit, "root_cell.go")).toBe(`${DiagCode.E_PERMISSION_DENIED}:1`);
      const rootRight = grant(store, ["emit:root_cell.go"]);
      expect(await admitCode(store, rootRight, "root_cell.go")).toBe("NO_ERROR");
    } finally {
      store.close();
    }
  });

  test("private denial precedes scope escape; topic external blocked; private fence view blocked", async () => {
    const store = openSeededStore();
    try {
      const root = grant(store, ["*"]);
      expect(await admitCode(store, root, "kb__secret.go", { scopeKey: "other_tenant" })).toBe(`${DiagCode.E_CONTRACT_VIOLATION}:1`);
      const revoked = grant(store, ["*"]);
      expect(revokePermitRow(store, revoked, NOW)).toBe(true);
      expect(await admitCode(store, revoked, "kb__secret.go")).toBe(`${DiagCode.E_CONTRACT_VIOLATION}:1`);
      expect(await admitCode(store, revoked, "kb__public.go")).toBe(`${DiagCode.E_PERMIT_REVOKED}:1`);
      expect(await admitCode(store, root, "topic.kb__events")).toBe(`${DiagCode.E_CONTRACT_VIOLATION}:1`);
      expect(await admitCode(store, root, "topic.root_events")).toBe(`${DiagCode.E_CONTRACT_VIOLATION}:1`);
      expect(await admitCode(store, root, "kb__public.go", { viewFence: "kb__summary" })).toBe(`${DiagCode.E_CONTRACT_VIOLATION}:1`);
      expect(await admitCode(store, root, "kb__public.go", { viewFence: "kb__open" })).toBe("NO_ERROR");
    } finally {
      store.close();
    }
  });

  test("internal caller_module seam: own module scenario admitted, other module denied", async () => {
    const store = openSeededStore();
    try {
      const explicit = grant(store, ["emit:kb__secret.go"]);
      expect(await admitCode(store, explicit, "kb__secret.go", { callerModule: "kb" })).toBe("NO_ERROR");
      expect(await admitCode(store, explicit, "kb__secret.go", { callerModule: "wf" })).toBe(`${DiagCode.E_CONTRACT_VIOLATION}:1`);
      const noRight = grant(store, ["emit:kb__public.go"]);
      expect(await admitCode(store, noRight, "kb__secret.go", { callerModule: "kb" })).toBe(`${DiagCode.E_PERMISSION_DENIED}:1`);
    } finally {
      store.close();
    }
  });
});

describe("internal send, awaitSend, topic, io reply, fence view", () => {
  test("intra-module send succeeds and child inherits scope, taint, corr, causation, permit, root", () => {
    const reg = registry();
    const ctx = ctxFor(reg, "kb__public.go");
    expect(ctx.cellModule).toBe("kb");
    expect(ctx.prefetchDefs.map((def) => def.def.id)).toEqual(["kb__summary"]);
    const output = { effects: [{ kind: "Send" as const, target: "kb__secret.go", payload: {} }], logs: [] };
    expect(validateTurnOutputEffects(ctx, output, reg)).toBeNull();
    const plan = planTurnCommitCore({
      signal: signalRow({}),
      ctx,
      output,
      redactedInputJson: "{}",
      redactedPrefetchedJson: null,
      redactedPreStateJson: null,
      redactedLogs: [],
      nowMs: NOW,
      durationMs: 1,
      hmac: hmacSha256Hex,
    });
    expect(plan.childSignals).toHaveLength(1);
    const child = plan.childSignals[0];
    if (child === undefined) throw new Error("child signal missing");
    expect(child.target).toBe("kb__secret.go");
    expect(child.scope_key).toBe("tenant");
    expect(child.taint).toBe("untrusted");
    expect(child.corr_id).toBe("corr_1");
    expect(child.causation_id).toBe("sig_1");
    expect(child.permit_id).toBe("perm_1");
    expect(child.root_id).toBe("perm_root");
  });

  test("cross-module and root send to private denied fault cell despite declared rights; dynamic target denied", () => {
    const reg = registry();
    for (const sender of ["wf__public.go", "root_cell.go"]) {
      const ctx = ctxFor(reg, sender);
      const output = { effects: [{ kind: "Send" as const, target: "kb__secret.go", payload: {} }], logs: [] };
      expect(codeOf(() => validateTurnOutputEffects(ctx, output, reg))).toBe(DiagCode.E_CONTRACT_VIOLATION);
      expect(culpritOf(() => validateTurnOutputEffects(ctx, output, reg))).toBe("cell");
      expect(exitOf(() => validateTurnOutputEffects(ctx, output, reg))).toBe(1);
    }
    const wf = ctxFor(reg, "wf__public.go");
    const dynamic = `kb__${"secret"}.go`;
    expect(codeOf(() => validateTurnOutputEffects(wf, { effects: [{ kind: "Send", target: dynamic, payload: {} }], logs: [] }, reg))).toBe(
      DiagCode.E_CONTRACT_VIOLATION,
    );
    const partitioned = "kb__secret:pk_1.go";
    expect(
      codeOf(() => validateTurnOutputEffects(wf, { effects: [{ kind: "Send", target: partitioned, payload: {} }], logs: [] }, reg)),
    ).toBe(DiagCode.E_CONTRACT_VIOLATION);
    for (const spoof of ["KB__secret.go", "kb-secret.go", "kb__secret2.go"]) {
      expect(codeOf(() => validateTurnOutputEffects(wf, { effects: [{ kind: "Send", target: spoof, payload: {} }], logs: [] }, reg))).toBe(
        DiagCode.E_CONTRACT_VIOLATION,
      );
    }
  });

  test("public cross-module send needs declared right; awaitSend reply spoof and io reply spoof denied", () => {
    const reg = registry();
    const wf = ctxFor(reg, "wf__public.go");
    expect(validateTurnOutputEffects(wf, { effects: [{ kind: "Send", target: "kb__public.go", payload: {} }], logs: [] }, reg)).toBeNull();
    const stripped: ClaimedTurnContext = { ...wf, requiredRights: [] };
    expect(
      codeOf(() =>
        validateTurnOutputEffects(stripped, { effects: [{ kind: "Send", target: "kb__public.go", payload: {} }], logs: [] }, reg),
      ),
    ).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(
      codeOf(() =>
        validateTurnOutputEffects(
          wf,
          {
            effects: [
              { kind: "Send", target: "kb__public.go", payload: {}, reply_to: "kb__secret.done", cancel_key: "slot_1" },
              { kind: "Send", target: "wf__public.done", payload: {}, deliver_at: NOW + 1_000, cancel_key: "slot_1" },
            ],
            logs: [],
          },
          reg,
        ),
      ),
    ).toBe(DiagCode.E_CONTRACT_VIOLATION);
    const kb = ctxFor(reg, "kb__public.go");
    expect(
      validateTurnOutputEffects(
        kb,
        {
          effects: [
            { kind: "Send", target: "kb__secret.go", payload: {}, reply_to: "kb__public.done", cancel_key: "slot_1" },
            { kind: "Io", resource_id: "probe", op: "echo", request: {}, reply_to: "kb__secret.done" },
          ],
          logs: [],
        },
        reg,
      ),
    ).toBeNull();
    expect(
      codeOf(() =>
        validateTurnOutputEffects(
          wf,
          { effects: [{ kind: "Io", resource_id: "probe", op: "echo", request: {}, reply_to: "kb__secret.done" }], logs: [] },
          reg,
        ),
      ),
    ).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(
      codeOf(() =>
        validateTurnOutputEffects(
          wf,
          {
            effects: [
              {
                kind: "Send",
                target: "kb__public.go",
                payload: {},
                precondition: { view_fence: { view_id: "kb__summary", params: {}, expected_result_sha256: "b".repeat(64) } },
              },
            ],
            logs: [],
          },
          reg,
        ),
      ),
    ).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });

  test("topic fan-out: intra allowed, cross and root denied, subscriber boundary enforced both ways", () => {
    const reg = registry();
    const kb = ctxFor(reg, "kb__public.go");
    expect(kb.topicSubscribers["topic.kb__events"]).toEqual(["kb__public", "kb__secret"]);
    expect(
      validateTurnOutputEffects(kb, { effects: [{ kind: "Send", target: "topic.kb__events", payload: {} }], logs: [] }, reg),
    ).toBeNull();
    const wf = ctxFor(reg, "wf__public.go");
    expect(
      codeOf(() => validateTurnOutputEffects(wf, { effects: [{ kind: "Send", target: "topic.kb__events", payload: {} }], logs: [] }, reg)),
    ).toBe(DiagCode.E_CONTRACT_VIOLATION);
    const root = ctxFor(reg, "root_cell.go");
    expect(
      validateTurnOutputEffects(root, { effects: [{ kind: "Send", target: "topic.root_events", payload: {} }], logs: [] }, reg),
    ).toBeNull();
    expect(
      codeOf(() =>
        assertEffectsModuleTargetsCore([{ kind: "Send", target: "topic.kb__events", payload: {} }], reg, "kb", {
          "topic.kb__events": ["kb__secret", "root_cell"],
        }),
      ),
    ).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(
      codeOf(() =>
        assertEffectsModuleTargetsCore([{ kind: "Send", target: "topic.root_events", payload: {} }], reg, undefined, {
          "topic.root_events": ["root_cell", "kb__secret"],
        }),
      ),
    ).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(
      codeOf(() =>
        assertEffectsModuleTargetsCore([{ kind: "Send", target: "topic.kb__events", payload: {} }], reg, "kb", {
          "topic.kb__events": ["wf__secret"],
        }),
      ),
    ).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });

  test("prefetch private view intra allowed, cross denied at context build, public view cross allowed", () => {
    const reg = registry();
    expect(ctxFor(reg, "wf__public.go").prefetchDefs.map((def) => def.def.id)).toEqual(["kb__open"]);
    expect(ctxFor(reg, "kb__secret.go").prefetchDefs.map((def) => def.def.id)).toEqual(["kb__summary"]);
    const crossRegObject: Record<string, unknown> = JSON.parse(JSON.stringify(registryObject()));
    const cells: Record<string, Record<string, unknown>> = JSON.parse(JSON.stringify(crossRegObject["cells"]));
    const wfCell = cells["wf__public"];
    if (wfCell !== undefined) wfCell["prefetch"] = { summary: { view_id: "kb__summary" } };
    crossRegObject["cells"] = cells;
    const crossReg = parseRegistryJsonCore(canonicalizeJcs(JSON.parse(JSON.stringify(crossRegObject))));
    expect(codeOf(() => ctxFor(crossReg, "wf__public.go"))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    const privateRegObject: Record<string, unknown> = JSON.parse(JSON.stringify(registryObject()));
    const privateCells: Record<string, Record<string, unknown>> = JSON.parse(JSON.stringify(privateRegObject["cells"]));
    const rootCell = privateCells["root_cell"];
    if (rootCell !== undefined) rootCell["prefetch"] = { summary: { view_id: "kb__summary" } };
    privateRegObject["cells"] = privateCells;
    const privateReg = parseRegistryJsonCore(canonicalizeJcs(JSON.parse(JSON.stringify(privateRegObject))));
    expect(codeOf(() => ctxFor(privateReg, "root_cell.go"))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(culpritOf(() => ctxFor(privateReg, "root_cell.go"))).toBe("cell");
  });
});

describe("pre-turn gate and dry-run parity", () => {
  test("queued private signal: external and cross caller denied before wildcard right, intra caller passes", () => {
    const reg = registry();
    const signal = signalRow({ target: "kb__secret.go", causation_id: "sig_parent" });
    for (const caller of [undefined, "wf"]) {
      const ctx = buildClaimedTurnContextCore(
        signal,
        reg,
        rawTurn(caller),
        { max_attempts: 3, max_call_egress_bytes: 65_536 },
        resolveViewDef(reg),
      );
      expect(ctx.cellModule).toBe("kb");
      expect(ctx.cellVisibility).toBe("private");
      expect(ctx.caller_module).toBe(caller);
      expect(codeOf(() => assertPreTurnPermitCore(ctx, signal, NOW))).toBe(DiagCode.E_CONTRACT_VIOLATION);
      expect(exitOf(() => assertPreTurnPermitCore(ctx, signal, NOW))).toBe(1);
    }
    const intra = buildClaimedTurnContextCore(
      signal,
      reg,
      rawTurn("kb"),
      { max_attempts: 3, max_call_egress_bytes: 65_536 },
      resolveViewDef(reg),
    );
    expect(codeOf(() => assertPreTurnPermitCore(intra, signal, NOW))).toBe("NO_ERROR");
    const topicSignal = signalRow({ target: "topic.kb__events", target_cell: "kb__secret", causation_id: "sig_parent" });
    const topicCtx = buildClaimedTurnContextCore(
      topicSignal,
      reg,
      rawTurn("wf"),
      { max_attempts: 3, max_call_egress_bytes: 65_536 },
      resolveViewDef(reg),
    );
    expect(codeOf(() => assertPreTurnPermitCore(topicCtx, topicSignal, NOW))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });

  test("collect order puts private first; dry-run would_deny matches live admission and pre-turn", () => {
    const reg = registry();
    const collected = collectPreTurnDenialsCore({
      permitRevoked: true,
      rootRevoked: false,
      permitExpiresAt: null,
      permitPausedUntil: null,
      permitBudget: 5,
      rootBudget: 5,
      continuation: false,
      permitScopeKey: "tenant",
      scopeKey: "tenant",
      requiredRight: "emit:kb__secret.go",
      permitRights: ["*"],
      taint: "clean",
      requireClean: false,
      target: "kb__secret.go",
      liveEpoch: 0,
      nowMs: NOW,
      target_module: "kb",
      target_visibility: "private",
    });
    expect(collected[0]?.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    const rawAdm = { permit: permitRow(["*"]), liveEpoch: 0, corrTurnCount: 0, queueFull: false, registryJson: null };
    const adm = buildAdmissionContextCore("sim", "kb__secret.go", {}, reg, rawAdm);
    expect(adm.target_module).toBe("kb");
    expect(adm.target_visibility).toBe("private");
    expect(adm.caller_module).toBeUndefined();
    const signal = signalRow({ target: "kb__secret.go", taint: "clean" });
    const turnCtx = buildClaimedTurnContextCore(
      signal,
      reg,
      rawTurn(),
      { max_attempts: 3, max_call_egress_bytes: 65_536 },
      resolveViewDef(reg),
    );
    const dry = evaluateDryRunWouldDenyCore({
      input: { target: "kb__secret.go", payload: {}, permit_id: "perm_1", scope_key: "tenant", taint: "clean" },
      adm,
      turnCtx,
      signal,
      rawCell: null,
      actualViewFenceSha256: null,
      nowMs: NOW,
    });
    expect(dry).toEqual([DiagCode.E_CONTRACT_VIOLATION]);
    expect(
      codeOf(() =>
        validateAdmissionChecks({
          input: {
            target: "kb__secret.go",
            payload: {},
            schema: objSchema,
            permit_id: "perm_1",
            signal_id: "sig_dry",
            taint: "clean",
            scope_key: "tenant",
          },
          adm,
          reg,
          preVaultSet: new Set(),
        }),
      ),
    ).toBe(dry[0] ?? "");
    expect(codeOf(() => assertPreTurnPermitCore(turnCtx, signal, NOW))).toBe(dry[0] ?? "");
    const intraAdm = buildAdmissionContextCore("sim", "kb__secret.go", {}, reg, rawAdm, "kb");
    const intraDry = evaluateDryRunWouldDenyCore({
      input: { target: "kb__secret.go", payload: {}, permit_id: "perm_1", scope_key: "tenant", taint: "clean" },
      adm: intraAdm,
      turnCtx,
      signal,
      rawCell: null,
      actualViewFenceSha256: null,
      nowMs: NOW,
    });
    expect(intraDry).toEqual([]);
  });

  test("caller_module derived from causation parent module, never meta; missing parent fail-closed", () => {
    const store = openSeededStore();
    try {
      const insert = (row: SignalRow): void => {
        inImmediateTxn(store, (db) => insertSignalInTxn(store, db, row));
      };
      insert(signalRow({ id: "sig_kb_parent", target: "kb__public.go", status: "committed" }));
      insert(signalRow({ id: "sig_wf_parent", target: "wf__public.go", status: "committed" }));
      insert(signalRow({ id: "sig_topic_parent", target: "topic.kb__events", target_cell: "kb__secret", status: "committed" }));
      const child = signalRow({ id: "sig_child", target: "kb__secret.go", causation_id: "sig_kb_parent" });
      expect(readTurnRows(store, child).caller_module).toBe("kb");
      expect(readTurnRows(store, { ...child, causation_id: "sig_wf_parent" }).caller_module).toBe("wf");
      expect(readTurnRows(store, { ...child, causation_id: "sig_topic_parent" }).caller_module).toBe("kb");
      expect(readTurnRows(store, { ...child, causation_id: "sig_missing" }).caller_module).toBeUndefined();
      expect(readTurnRows(store, { ...child, causation_id: null }).caller_module).toBeUndefined();
    } finally {
      store.close();
    }
  });
});

describe("steward repair and passive meta_tags", () => {
  test("repairQuarantinedCell repairs quarantined private cell", () => {
    const store = openSeededStore();
    try {
      inImmediateTxn(store, (db) => {
        db.run(
          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, deleted_at, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          ["kb__secret", "tenant", "_singleton", 1, 3, "clean", "{}", "quarantined", null, NOW],
        );
      });
      const repaired = repairQuarantinedCell(store, "tenant", "kb__secret", true, NOW + 1);
      expect(repaired.cell_type).toBe("kb__secret");
      expect(repaired.status).toBe("active");
      const rows = withReadonlyViewDb(store, (db) => [
        ...db.all<{ status: string }>("SELECT status FROM cells WHERE cell_type = 'kb__secret'"),
      ]);
      expect(rows).toEqual([{ status: "active" }]);
    } finally {
      store.close();
    }
  });

  test("meta_tags module filter is passive: private rows included on tag match, stamp ignored", () => {
    const store = openSeededStore();
    try {
      inImmediateTxn(store, (db) => {
        for (const cellType of ["kb__public", "kb__secret", "wf__public", "root_cell"]) {
          db.run(
            "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, deleted_at, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [cellType, "tenant", "_singleton", 1, 1, "clean", "{}", "active", null, NOW],
          );
        }
      });
      const kbTagged = handleLogSnapshot(store, { mode: "state", scope_keys: ["tenant"], meta_tags: { module: "kb" } });
      expect(kbTagged.entries.map((entry) => entry.cell_type).sort()).toEqual(["kb__public", "root_cell"]);
      const wfTagged = handleLogSnapshot(store, { mode: "state", scope_keys: ["tenant"], meta_tags: { module: "wf" } });
      expect(wfTagged.entries.map((entry) => entry.cell_type).sort()).toEqual(["kb__secret", "wf__public"]);
      const untagged = handleLogSnapshot(store, { mode: "state", scope_keys: ["tenant"] });
      expect(untagged.entries.map((entry) => entry.cell_type).sort()).toEqual(["kb__public", "kb__secret", "root_cell", "wf__public"]);
    } finally {
      store.close();
    }
  });
});
