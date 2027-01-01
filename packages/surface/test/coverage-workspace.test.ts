import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ServerSupervisor, assertRuntimeEnvConfig } from "@capcli/engine";
import type { JcsObject, ParsedCommand, VerbResult } from "@capcli/protocol";
import { assertOfflineDispatchAllowed, dispatchVerb } from "../src/dispatch.wire.js";
import { activeContracts, dryRunPlan, ensureBundleSigningKey, knownCellIds, runInitVerb } from "../src/init.wire.js";
import type { LocalSurfaceContext, SurfaceContext } from "../src/surface.types.js";
import { withLocalTransportApp } from "../src/transport.wire.js";

const roots: string[] = [];
const savedEnv = new Map<string, string | undefined>();
const setEnv = (key: string, value: string): void => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  process.env[key] = value;
};
afterAll(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const tempWs = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-covws-"));
  roots.push(dir);
  return dir;
};
type CtxOver = Partial<Omit<LocalSurfaceContext, "mode">> & { mode?: "local" | "remote" };
const ctxFor = (ws: string, over: CtxOver = {}): SurfaceContext => {
  const base: LocalSurfaceContext = {
    mode: "local",
    workspaceDir: ws,
    stateDir: join(ws, ".capcli"),
    storePath: join(ws, ".capcli", "private", "capcli.db"),
    isTty: false,
    hostUid: process.getuid?.(),
  };
  return over.mode === "remote" ? { ...base, ...over, mode: "remote" } : { ...base, ...over, mode: "local" };
};
const noRpc = {
  invokeControlVerb: async (): Promise<never> => {
    throw new Error("no rpc in coverage workspace test");
  },
};
const strField = (value: unknown, key: string): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" ? field : undefined;
};
const codeOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return "OK";
  } catch (err) {
    const diagnostic: unknown = typeof err === "object" && err !== null ? Reflect.get(err, "diagnostic") : undefined;
    const remedy = strField(diagnostic, "remedy") ?? (err instanceof Error ? err.message : String(err));
    return `${strField(diagnostic, "code") ?? ""} ${remedy}`;
  }
};

const ORDER_CELL = `
import { cell, int, s } from "@capcli/sdk";
export default cell("order").doc("Order approval cell. Second sentence here.").summary("Orders").partitioned("id")
.state(s.object({ id: s.string(), status: s.enum(["awaiting_approval","approved","open"]).index(), amount: s.int(), gate_id: s.string().nullable() }))
.messages({
 open: { schema: s.object({ id: s.string(), amount: s.int() }), require_clean: true, transitions: [["null","awaiting_approval"]] },
 approve: { schema: s.object({ id: s.string(), gate_id: s.string(), decision: s.string(), note: s.string().optional() }), require_clean: true, require_right: "approve:order.gate", transitions: [["awaiting_approval","approved"]] },
 ping2: { schema: s.object({ id: s.string() }), transitions: [["approved","open"],["open","open"]] },
})
.handlers({
 open: ({ctx,payload}) => [ctx.mutate({ id: payload.id, status: "awaiting_approval", amount: payload.amount, gate_id: "gate-1" })],
 approve: ({ctx,state,payload}) => [ctx.mutate({ id: payload.id, status: "approved", amount: state?.amount ?? int(0), gate_id: null })],
 ping2: ({ctx,state,payload}) => [ctx.mutate({ id: payload.id, status: "open", amount: state?.amount ?? int(0), gate_id: null })],
})
.fixtures((f)=>[f.turn({ name:"open_happy", golden:true, state:null, message:"open", payload:{id:"o1",amount:int(5)}, expectEffects:[{kind:"Mutate"}] })])
.build();
`;
const API_RESOURCE = `
import { resource, s } from "@capcli/sdk";
export default resource("api").http({ base_url_ref: "endpoint://api_base", auth: { type: "bearer", vault_ref: "vault://api_sk" }, rate_limit: { calls_per_min: 60, calls_per_month: 1000 } })
.operations({ echo: { method: "POST", path: "/echo", delivery: "idempotent", idempotency_header: "Idempotency-Key", req: s.object({ id: s.string() }), res: s.object({ id: s.string() }), sim_mock: { id: "sim" } } })
.webhook({ signature_header: "x-sig", scheme: "hmac_sha256", vault_ref: "vault://api_whsec", tolerance_seconds: 300, target: "order.ping2", scope_key_from: "$.scope_key", partition_key_from: "$.id", payload_map: { id: "$.id" } })
.build();
`;
const GRAPH_VIEW = `
import { externalView, int, s } from "@capcli/sdk";
export default externalView("graph", "impact")
  .doc("Transitive outbound graph impact traversal")
  .taint_policy("aggregate")
  .params(s.object({ root: s.string(), max_depth: s.int().optional() }))
  .row(s.object({ id: s.string(), depth: s.int(), title: s.string() }))
  .sim_mock([{ id: "n2", depth: int(1), title: "Downstream" }])
  .build();
`;

let ws = "";
let ctx: SurfaceContext;
let rootToken = "";
let agentToken = "";
const run = (parsed: ParsedCommand): Promise<VerbResult> => dispatchVerb(ctx, parsed, noRpc);
const asRoot = (parsed: ParsedCommand): ParsedCommand => ({ ...parsed, options: { ...parsed.options, permit: rootToken } });

const fakeSupervisorFor = (stateDir: string): ServerSupervisor => ({
  stateDir,
  token: "cov-supervisor-token",
  projections: async () => [
    { id: "io", status: "up", lag_commit_seq: 0, quarantined_count: 0, degraded: false },
    { id: "graph", status: "up", lag_commit_seq: 0, quarantined_count: 0, degraded: false },
  ],
  queryRoute: async (req) => {
    if (req.provider !== "graph" || req.view !== "impact") throw new Error(`unknown provider ${req.provider}.${req.view}`);
    return {
      items: [
        { id: "n1", depth: 0, title: "Root" },
        { id: "n2", depth: 1, title: "Downstream" },
      ],
      pagination: { has_more: false, next_cursor: null },
      read_epoch: 1,
      taint: "clean",
    };
  },
  repair: async () => ({ rebuilt: true, high_water_commit_seq: 1, quarantined_count: 0 }),
  vaultScan: async (text) => ({ leaked: text.includes("testsecret") }),
  vaultSecretSet: async (vaultRef) => ({ vault_ref: vaultRef, set: true, vault_backend: "plaintext", source: "vault_file" }),
  vaultReload: async (vaultRefs) => ({ reloaded_count: vaultRefs.length, vault_backend: "plaintext", env_sourced_refs: [] }),
  vaultCheck: async (refs) => ({ ok: true, checked_count: refs.length }),
  serverConfig: (id) =>
    id === "graph"
      ? { id: "graph", kind: "view", data_dir: "private/servers/graph", read_after_write: false, max_restart_attempts: 1 }
      : undefined,
  profile: "embedded",
  sqlViewQuery: async () => ({
    items: [],
    pagination: { has_more: false, next_cursor: null },
    view_sha256: "0".repeat(64),
    result_sha256: "0".repeat(64),
    read_epoch: 0,
    taint: "clean" as const,
  }),
  restartServer: async () => undefined,
  stop: async () => undefined,
});

interface WorkspaceFixture {
  readonly ws: string;
  readonly ctx: SurfaceContext;
  readonly rootToken: string;
  readonly agentToken: string;
}
const setupWorkspace = async (): Promise<WorkspaceFixture> => {
  const fixtureWs = tempWs();
  const fixtureCtx: SurfaceContext = { ...ctxFor(fixtureWs), supervisor: fakeSupervisorFor(join(fixtureWs, ".capcli")) };
  const init = await runInitVerb(fixtureCtx, { seed: true }, [], noRpc);
  expect(init.ok).toBe(true);
  mkdirSync(join(fixtureWs, "contracts", "views"), { recursive: true });
  mkdirSync(join(fixtureWs, "resources"), { recursive: true });
  writeFileSync(join(fixtureWs, "cells", "order.ts"), ORDER_CELL);
  writeFileSync(
    join(fixtureWs, "views", "orders.sql"),
    "SELECT partition_key, scope_key, json_extract(json_state,'$.status') AS status, CAST(json_extract(json_state,'$.amount') AS INTEGER) AS amount FROM cells WHERE cell_type='order' AND deleted_at IS NULL AND (:scope_key='*' OR scope_key=:scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit\n",
  );
  writeFileSync(join(fixtureWs, "contracts", "views", "graph_impact.ts"), GRAPH_VIEW);
  writeFileSync(join(fixtureWs, "resources", "api.ts"), API_RESOURCE);
  const manifest: Record<string, unknown> = JSON.parse(readFileSync(join(fixtureWs, "system.manifest"), "utf8"));
  manifest["view_providers"] = ["graph"];
  writeFileSync(join(fixtureWs, "system.manifest"), JSON.stringify(manifest, null, 2));
  const fixtureRoot = readFileSync(join(fixtureWs, ".capcli", "private", "keys", "root.key"), "utf8").trim();
  const fixtureAgent = readFileSync(join(fixtureWs, ".capcli", "private", "keys", "agent.key"), "utf8").trim();
  const verify = await dispatchVerb(fixtureCtx, { verb: "verify", positional: [], options: { permit: fixtureRoot, fast: true } }, noRpc);
  expect(verify.ok).toBe(true);
  const apply = await dispatchVerb(fixtureCtx, { verb: "apply", positional: [], options: { permit: fixtureRoot } }, noRpc);
  expect(apply.data["outcome"]).toBe("applied");
  return { ws: fixtureWs, ctx: fixtureCtx, rootToken: fixtureRoot, agentToken: fixtureAgent };
};

beforeAll(async () => {
  setEnv("CAPCLI_SECRET_V2_6170695F736B", "testsecret");
  setEnv("CAPCLI_SECRET_V2_6170695F7768736563", "whsec");
  ({ ws, ctx, rootToken, agentToken } = await setupWorkspace());
}, 60_000);

describe("init variants", () => {
  test.serial("dry-run plans for workspace/scaffold/resource/worktree/refresh modes", async () => {
    const fresh = tempWs();
    const plan = dryRunPlan(ctxFor(fresh), { dry_run: true, seed: true }, []);
    expect(plan.ok).toBe(true);
    expect(JSON.stringify(plan.data)).toContain("would_write");
    const scaffoldPlan = dryRunPlan(ctx, { dry_run: true }, ["scaffold", "cell", "draftx"]);
    expect(scaffoldPlan.ok).toBe(true);
    expect(dryRunPlan(ctx, { dry_run: true, refresh_surface: true }, []).ok).toBe(true);
    expect(dryRunPlan(ctx, { dry_run: true, slice: "order" }, []).ok).toBe(true);
    expect(activeContracts(ctx).registry).not.toBeNull();
    expect(knownCellIds(ctx).has("order")).toBe(true);
    expect(ensureBundleSigningKey(ctx.stateDir).length).toBeGreaterThan(0);
    const viaVerb = await runInitVerb(ctxFor(fresh), { dry_run: true, seed: true }, [], noRpc);
    expect(viaVerb.ok).toBe(true);
    expect(existsSync(join(fresh, "system.manifest"))).toBe(false);
  });

  test.serial("scaffold cell/view/scenario, bad names, refresh-surface, already initialized", async () => {
    const cell = await runInitVerb(ctx, {}, ["scaffold", "cell", "draftcell"], noRpc);
    expect(cell.ok).toBe(true);
    expect(existsSync(join(ws, "cells", "draftcell.ts"))).toBe(true);
    expect((await runInitVerb(ctx, {}, ["scaffold", "view", "draftview"], noRpc)).ok).toBe(true);
    expect((await runInitVerb(ctx, {}, ["scaffold", "scenario", "draftscen"], noRpc)).ok).toBe(true);
    expect(await codeOf(runInitVerb(ctx, {}, ["scaffold", "cell", "Bad Name!"], noRpc))).toContain("E_");
    expect((await runInitVerb(ctx, { refresh_surface: true }, [], noRpc)).ok).toBe(true);
    expect(await codeOf(runInitVerb(ctx, { seed: true }, [], noRpc))).toContain("already");
    rmSync(join(ws, "cells", "draftcell.ts"), { force: true });
    rmSync(join(ws, "views", "draftview.sql"), { force: true });
    rmSync(join(ws, "scenarios", "draftscen.ts"), { force: true });
  });

  test.serial("worktree init for known slice, unknown slice rejected", async () => {
    const worktree = await runInitVerb(ctx, { slice: "order" }, [], noRpc);
    expect(worktree.ok).toBe(true);
    expect(await codeOf(runInitVerb(ctx, { slice: "ghost" }, [], noRpc))).toContain("E_");
  });

  test.serial("openapi resource from confined local file; missing and escaping paths rejected", async () => {
    writeFileSync(
      join(ws, "openapi.json"),
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "probe", version: "1" },
        servers: [{ url: "http://127.0.0.1:8080" }],
        paths: {
          "/echo": {
            post: {
              operationId: "echo",
              requestBody: {
                content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } } },
              },
              responses: {
                "200": {
                  description: "ok",
                  content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } } } } },
                },
              },
            },
          },
        },
      }),
    );
    const result = await runInitVerb(ctx, { openapi: "openapi.json", ops: ["echo"] }, ["resource", "pets"], noRpc);
    expect(result.ok).toBe(true);
    expect(existsSync(join(ws, "resources", "pets.ts"))).toBe(true);
    rmSync(join(ws, "resources", "pets.ts"), { force: true });
    rmSync(join(ws, "openapi.json"), { force: true });
    expect(await codeOf(runInitVerb(ctx, { openapi: "missing.json" }, ["pets2"], noRpc))).toContain("E_");
    expect(await codeOf(runInitVerb(ctx, { openapi: "../escape.json" }, ["pets3"], noRpc))).toContain("E_");
  });

  test.serial(
    "prod init mints no agent permit; scoped init does",
    async () => {
      const prod = tempWs();
      const prodInit = await runInitVerb(ctxFor(prod), { seed: true, env: "prod" }, [], noRpc);
      expect(prodInit.ok).toBe(true);
      expect(existsSync(join(prod, ".capcli", "private", "keys", "agent.key"))).toBe(false);
      const scoped = tempWs();
      const scopedInit = await runInitVerb(ctxFor(scoped), { seed: true, env: "prod", scope_key: "tenant_a" }, [], noRpc);
      expect(scopedInit.ok).toBe(true);
    },
    30_000,
  );
});

describe("status + lifecycle dispatch", () => {
  test.serial("status plain/caps/attention/drift/receipt/session and combo errors", async () => {
    const plain = await run(asRoot({ verb: "status", positional: [], options: {} }));
    expect(plain.ok).toBe(true);
    const caps = await run(asRoot({ verb: "status", positional: [], options: { caps: true, slice: "order", session: "sess1" } }));
    expect(JSON.stringify(caps.data)).toContain("order");
    const attention = await run(asRoot({ verb: "status", positional: [], options: { attention: true } }));
    expect(attention.ok).toBe(true);
    const drift = await run(asRoot({ verb: "status", positional: [], options: { drift: true } }));
    expect(drift.ok).toBe(true);
    const receipt = await run(asRoot({ verb: "status", positional: [], options: { receipt: true } }));
    expect(receipt.ok).toBe(true);
    expect(await codeOf(run(asRoot({ verb: "status", positional: [], options: { caps: true, drift: true } })))).toContain("E_");
    expect(await codeOf(run(asRoot({ verb: "status", positional: [], options: { watch: true } })))).toContain("E_");
    expect(await codeOf(run(asRoot({ verb: "status", positional: [], options: { caps: true, slice: "ghost" } })))).toContain("E_");
    expect(await codeOf(run(asRoot({ verb: "status", positional: ["extra"], options: {} })))).toContain("E_");
  });

  test.serial("down without endpoint, unreachable endpoint, routed verbs rejected offline", async () => {
    const down = await run({ verb: "down", positional: [], options: {} });
    expect(down.data["stopped"]).toBe(false);
    const unreachable = {
      invokeControlVerb: async (): Promise<never> => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      },
    };
    const downRemote = await dispatchVerb(
      ctxFor(ws, { endpoint: join(ws, "nope.sock"), permitToken: rootToken }),
      { verb: "down", positional: [], options: {} },
      unreachable,
    );
    expect(downRemote.data["stopped"]).toBe(false);
    const boom = {
      invokeControlVerb: async (): Promise<never> => {
        throw new Error("kaboom");
      },
    };
    expect(
      await codeOf(
        dispatchVerb(
          ctxFor(ws, { endpoint: join(ws, "x.sock"), permitToken: rootToken }),
          { verb: "down", positional: [], options: {} },
          boom,
        ),
      ),
    ).toContain("kaboom");
    expect(await codeOf(run({ verb: "up", positional: [], options: {} }))).toContain("E_");
    expect(await codeOf(run({ verb: "mcp", positional: [], options: {} }))).toContain("E_");
    expect(await codeOf(run({ verb: "query", positional: ["orders"], options: {} }))).toContain("E_");
    expect(() => assertRuntimeEnvConfig()).not.toThrow();
    expect(() => assertOfflineDispatchAllowed(ctx.storePath, "status")).not.toThrow();
  });
});

describe("permit verbs", () => {
  test.serial("list/inspect/grant/revoke lifecycle with gates and arg-shape errors", async () => {
    const list = await run(asRoot({ verb: "permit", positional: ["list"], options: {} }));
    expect(Number(list.data["count"])).toBeGreaterThanOrEqual(2);
    const ids = Array.isArray(list.data["ids"]) ? list.data["ids"].filter((v): v is string => typeof v === "string") : [];
    const rootId = ids[0] ?? "";
    const inspected = await run(asRoot({ verb: "permit", positional: ["inspect", rootId], options: {} }));
    expect(inspected.ok).toBe(true);
    const dryGrant = await run(
      asRoot({
        verb: "permit",
        positional: ["grant"],
        options: { dry_run: true, rights: ["view:orders"], principal: "agent", turn_budget: 50 },
      }),
    );
    expect(dryGrant.ok).toBe(true);
    const grant = await run(
      asRoot({
        verb: "permit",
        positional: ["grant"],
        options: { rights: ["view:orders", "emit:order.open"], principal: "agent", turn_budget: 50, scope_key: "tenant_a" },
      }),
    );
    expect(grant.ok).toBe(true);
    const grantedId = String(grant.data["permit_id"] ?? grant.data["id"] ?? "");
    expect(grantedId.length).toBeGreaterThan(0);
    expect(
      await codeOf(run(asRoot({ verb: "permit", positional: ["grant"], options: { rights: ["view:ghost"], principal: "agent" } }))),
    ).toContain("E_");
    expect(
      await codeOf(run(asRoot({ verb: "permit", positional: ["grant"], options: { rights: ["view:orders"], turn_budget: 0 } }))),
    ).toContain("E_");
    expect(await codeOf(run(asRoot({ verb: "permit", positional: ["grant"], options: { rights: ["not a right"] } })))).toContain("E_");
    expect(await codeOf(run(asRoot({ verb: "permit", positional: ["lst"], options: {} })))).toContain("did you mean");
    expect(await codeOf(run(asRoot({ verb: "permit", positional: ["inspect"], options: {} })))).toContain("E_");
    expect(await codeOf(run(asRoot({ verb: "permit", positional: ["list"], options: { rights: ["view:orders"] } })))).toContain("E_");
    const dryRevoke = await run(asRoot({ verb: "permit", positional: ["revoke", grantedId], options: { dry_run: true } }));
    expect(dryRevoke.ok).toBe(true);
    expect(await codeOf(run(asRoot({ verb: "permit", positional: ["revoke", grantedId], options: {} })))).toContain("E_");
    const revoked = await run(asRoot({ verb: "permit", positional: ["revoke", grantedId], options: { confirm: true } }));
    expect(revoked.ok).toBe(true);
  });

  test.serial("agent permit restrictions and approve with no gate candidates", async () => {
    const asAgent = (parsed: ParsedCommand): ParsedCommand => ({ ...parsed, options: { ...parsed.options, permit: agentToken } });
    expect(await codeOf(run(asAgent({ verb: "permit", positional: ["list"], options: {} })))).toContain("E_");
    expect(await codeOf(run(asRoot({ verb: "permit", positional: ["approve", "gate-404"], options: {} })))).toContain("E_");
    expect(await codeOf(run(asRoot({ verb: "permit", positional: ["approve"], options: {} })))).toContain("E_");
  });
});

interface SyncFlags {
  readonly since?: string;
  readonly have?: string;
  readonly fields?: readonly string[];
  readonly budget?: number;
  readonly ifState?: string;
}
const invoke = async (command: string, args: JcsObject, sync: SyncFlags = {}, permit: string = rootToken): Promise<unknown> =>
  withLocalTransportApp(ctx, { permitToken: permit, headers: {}, isTty: false }, async (app) =>
    app.invoke({
      command,
      args,
      sync: { format: "json", ...sync },
      headers: {},
      traceId: "cov-trace",
    }),
  );
const outcomeText = (outcome: unknown): string => JSON.stringify(outcome);

describe("emit verbs (offline admission + dry-run)", () => {
  test.serial("admit, dedup, fixture dry-run, state override, @file payload", async () => {
    const admitted = await run(
      asRoot({ verb: "emit", positional: ["order:o1.open"], options: { target: "order:o1.open", dedup_key: "cov-dedup-1" } }),
    ).catch((err: unknown) => err);
    expect(String(admitted)).toContain("missing required");
    const emit = await invoke("emit", {
      target: "order:o1.open",
      payload: JSON.stringify({ id: "o1", amount: 5 }),
      dedup_key: "cov-dedup-1",
    });
    expect(outcomeText(emit)).toContain("ok");
    const again = await invoke("emit", {
      target: "order:o1.open",
      payload: JSON.stringify({ id: "o1", amount: 5 }),
      dedup_key: "cov-dedup-1",
    });
    expect(outcomeText(again)).toContain("ok");
    const dry = await invoke("emit", { target: "order:o1.open", payload: JSON.stringify({ id: "o2", amount: 9 }), dry_run: true });
    expect(outcomeText(dry)).toContain("ok");
    const fixture = await invoke("emit", { target: "order.open_happy", fixture: "open_happy", dry_run: true });
    expect(outcomeText(fixture)).toContain("ok");
    writeFileSync(join(ws, "payload.json"), JSON.stringify({ id: "o3", amount: 3 }));
    const fromFile = await invoke("emit", { target: "order:o3.open", payload: "@payload.json" });
    expect(outcomeText(fromFile)).toContain("ok");
    rmSync(join(ws, "payload.json"), { force: true });
  });

  test.serial("emit validation errors: unknown cell/msg, topic, io op, combos, wait offline, replay", async () => {
    expect(outcomeText(await invoke("emit", { target: "ghost:g1.open", payload: "{}" }))).toContain("error");
    expect(outcomeText(await invoke("emit", { target: "order:o1.nope", payload: "{}" }))).toContain("error");
    expect(outcomeText(await invoke("emit", { target: "topic.x", payload: "{}" }))).toContain("error");
    expect(outcomeText(await invoke("emit", { target: "api.nope", payload: "{}" }))).toContain("error");
    expect(outcomeText(await invoke("emit", { target: "order:o1.open", payload: "{bad json" }))).toContain("error");
    expect(outcomeText(await invoke("emit", { target: "order:o1.open", payload: JSON.stringify({ id: "o1" }) }))).toContain("error");
    expect(
      outcomeText(await invoke("emit", { target: "order:o1.open", payload: JSON.stringify({ id: "o1", amount: 5 }), wait: true })),
    ).toContain("error");
    expect(outcomeText(await invoke("emit", { target: "order:o1.open", payload: "{}", dry_run: true, wait: true }))).toContain("error");
    expect(outcomeText(await invoke("emit", { replay_dlq: "sig_404" }))).toContain("error");
    expect(outcomeText(await invoke("emit", { target: "order:o1.open", state: "{}", dry_run: false }))).toContain("error");
  });
});

describe("query + inspect via transport", () => {
  test.serial("query orders, sync token reuse, fields, budget, params errors", async () => {
    const first = await invoke("query", { view: "orders" });
    expect(outcomeText(first)).toContain("ok");
    const tokenMatch = /"sync_token":"([^"]+)"/.exec(outcomeText(first)) ?? /"token":"([^"]+)"/.exec(outcomeText(first));
    const token = tokenMatch?.[1] ?? "";
    expect(token.length).toBeGreaterThan(0);
    const since = await invoke("query", { view: "orders" }, { since: token });
    expect(outcomeText(since)).toContain("ok");
    const have = await invoke("query", { view: "orders" }, { have: token });
    expect(outcomeText(have)).toContain("ok");
    const fields = await invoke("query", { view: "orders" }, { fields: ["partition_key", "status"] });
    expect(outcomeText(fields)).toContain("ok");
    expect(outcomeText(await invoke("query", { view: "orders" }, { fields: ["nope_col"] }))).toContain("error");
    const budget = await invoke("query", { view: "orders" }, { budget: 50 });
    expect(outcomeText(budget)).toContain("ok");
    expect(outcomeText(await invoke("query", { view: "orders", params: "{bad" }))).toContain("error");
    expect(outcomeText(await invoke("query", { view: "orders", params: JSON.stringify({ cursor: "x" }) }))).toContain("error");
    expect(outcomeText(await invoke("query", { view: "ghost_view" }))).toContain("error");
    expect(outcomeText(await invoke("query", { view: "orders", params: JSON.stringify({ limit: 0 }) }))).toContain("error");
    const limited = await invoke("query", { view: "orders", params: JSON.stringify({ limit: 1 }) });
    expect(outcomeText(limited)).toContain("ok");
  });

  test.serial("default views + inspect targets", async () => {
    for (const view of ["inbox", "dlq", "quarantined", "ambiguous", "turns"]) {
      expect(outcomeText(await invoke("query", { view }))).toContain("ok");
    }
    expect(outcomeText(await invoke("query", { view: "pending_applies" }))).toContain("ok");
    for (const target of [
      "order",
      "order:o1",
      "view:orders",
      "resource:api",
      "inbox",
      "dlq",
      "quarantined",
      "ambiguous",
      "pending_applies",
    ]) {
      const result = await invoke("inspect", { target });
      expect(outcomeText(result)).toContain("ok");
    }
    expect(outcomeText(await invoke("inspect", { target: "mystery_target" }))).toContain("error");
    const turns = await invoke("inspect", { target: "order", turns: true, within: "7d", limit: 5 });
    expect(outcomeText(turns)).toContain("ok");
    expect(outcomeText(await invoke("inspect", { target: "order", turns: true, within: "bogus" }))).toContain("error");
    const forPermit = await invoke("inspect", { target: "order", for: "perm_whatever" });
    expect(outcomeText(forPermit).length).toBeGreaterThan(0);
  });

  test.serial("external view query via injected provider seam", async () => {
    const result = await invoke("query", { view: "graph.impact", params: JSON.stringify({ root: "n1" }) });
    expect(outcomeText(result)).toContain("Downstream");
    expect(outcomeText(await invoke("query", { view: "graph.nope", params: "{}" }))).toContain("error");
    expect(outcomeText(await invoke("query", { view: "graph.impact", params: JSON.stringify({ root: "n1", max_depth: 2 }) }))).toContain(
      "Downstream",
    );
  });

  test.serial("help paging, pick/out/quiet, unsupported command, denial for unprivileged permit", async () => {
    const help = await invoke("status", { help: true });
    expect(outcomeText(help)).toContain("capcli status");
    const picked = await invoke("status", { caps: true, pick: "cells" });
    expect(outcomeText(picked)).toContain("ok");
    const out = await invoke("status", { caps: true, out: "caps-out.json" });
    expect(outcomeText(out)).toContain("ok");
    expect(existsSync(join(ws, "caps-out.json"))).toBe(true);
    rmSync(join(ws, "caps-out.json"), { force: true });
    expect(outcomeText(await invoke("frobnicate", {}))).toContain("error");
    expect(outcomeText(await invoke("status", { caps: true }, {}, "perm_bogus_token"))).toContain("error");
  });
});

describe("data verbs", () => {
  test.serial("blob put/get, backup dry+real, restore dry, repair/reconcile errors", async () => {
    writeFileSync(join(ws, "blob.json"), JSON.stringify({ hello: "blob" }));
    const put = await run(asRoot({ verb: "data", positional: ["blob-put", "blob.json"], options: { mime: "application/json" } }));
    expect(put.ok).toBe(true);
    const sha = String(put.data["sha256"] ?? put.data["sha"] ?? "");
    expect(sha.length).toBeGreaterThan(0);
    const dryPut = await run(
      asRoot({ verb: "data", positional: ["blob-put", "blob.json"], options: { dry_run: true, mime: "application/json" } }),
    );
    expect(dryPut.ok).toBe(true);
    const get = await run(asRoot({ verb: "data", positional: ["blob-get", sha], options: { out: join(ws, "blob-out.json") } }));
    expect(get.ok).toBe(true);
    expect(readFileSync(join(ws, "blob-out.json"), "utf8")).toContain("hello");
    expect(await codeOf(run(asRoot({ verb: "data", positional: ["blob-get", "f".repeat(64)], options: { out: "x.txt" } })))).toContain(
      "E_",
    );
    expect(await codeOf(run(asRoot({ verb: "data", positional: ["blob-get", sha], options: {} })))).toContain("E_");
    const dryBackup = await run(asRoot({ verb: "data", positional: ["backup"], options: { dry_run: true } }));
    expect(dryBackup.ok).toBe(true);
    const backup = await run(asRoot({ verb: "data", positional: ["backup", join(ws, "backups")], options: {} }));
    expect(backup.ok).toBe(true);
    const snapPath = String(backup.data["file_path"] ?? "");
    expect(existsSync(snapPath)).toBe(true);
    const dryRestore = await run(asRoot({ verb: "data", positional: ["restore", snapPath], options: { dry_run: true } }));
    expect(dryRestore.ok).toBe(true);
    expect(await codeOf(run(asRoot({ verb: "data", positional: ["restore", snapPath], options: {} })))).toContain("E_");
    expect(await codeOf(run(asRoot({ verb: "data", positional: ["repair", "order"], options: {} })))).toContain("E_");
    expect(
      await codeOf(run(asRoot({ verb: "data", positional: ["reconcile-io", "io_404"], options: { confirm: true, resolution: "ok" } }))),
    ).toContain("E_");
    expect(await codeOf(run(asRoot({ verb: "data", positional: ["bogus-sub"], options: {} })))).toContain("E_");
    rmSync(join(ws, "blob.json"), { force: true });
    rmSync(join(ws, "blob-out.json"), { force: true });
    rmSync(join(ws, "backups"), { recursive: true, force: true });
  });
});

describe("verify + apply variants", () => {
  test.serial(
    "contracts-only, infer-rights, bundle-out, stage-only, approve/reject unknown",
    async () => {
      const fixture = await setupWorkspace();
      try {
        const runV = (parsed: ParsedCommand): Promise<VerbResult> =>
          dispatchVerb(fixture.ctx, { ...parsed, options: { ...parsed.options, permit: fixture.rootToken } }, noRpc);
        const contracts = await runV({ verb: "verify", positional: [], options: { fast: true, contracts_only: true } });
        expect(contracts.ok).toBe(true);
        const infer = await runV({ verb: "verify", positional: [], options: { fast: true, infer_rights: true } });
        expect(infer.ok).toBe(true);
        const bundleOut = await runV({
          verb: "verify",
          positional: [],
          options: { fast: true, bundle_out: join(fixture.ws, "bundle-out") },
        });
        expect(String(bundleOut.data["bundle_sha256"])).toMatch(/^[0-9a-f]{64}$/);
        expect(existsSync(join(fixture.ws, "bundle-out", "registry.json"))).toBe(true);
        const applyExported = await runV({ verb: "apply", positional: [join(fixture.ws, "bundle-out")], options: {} });
        expect(["applied", "staged", "noop"].includes(String(applyExported.data["outcome"]))).toBe(true);
        rmSync(join(fixture.ws, "bundle-out"), { recursive: true, force: true });
        expect(await codeOf(runV({ verb: "apply", positional: ["not-a-target!!"], options: {} }))).toContain("E_");
        expect(await codeOf(runV({ verb: "apply", positional: [], options: { approve: "pend_404" } }))).toContain("E_");
        expect(await codeOf(runV({ verb: "apply", positional: [], options: { reject: "pend_404" } }))).toContain("E_");
        const stageOnly = await runV({ verb: "apply", positional: [], options: { stage: true } });
        expect(stageOnly.ok).toBe(true);
      } finally {
        void fixture;
      }
    },
    60_000,
  );

  test.serial(
    "broken cell verify diagnostics, then restore",
    async () => {
      writeFileSync(join(ws, "cells", "broken.ts"), "export default 42;\n");
      const code = await codeOf(run(asRoot({ verb: "verify", positional: [], options: { fast: true } })));
      expect(code).toContain("E_");
      rmSync(join(ws, "cells", "broken.ts"), { force: true });
    },
    60_000,
  );

  test.serial(
    "fresh workspace apply with no staged bundle errors",
    async () => {
      const fresh = tempWs();
      const freshCtx = ctxFor(fresh);
      await runInitVerb(freshCtx, { seed: true }, [], noRpc);
      const token = readFileSync(join(fresh, ".capcli", "private", "keys", "root.key"), "utf8").trim();
      expect(await codeOf(dispatchVerb(freshCtx, { verb: "apply", positional: [], options: { permit: token } }, noRpc))).toContain("E_");
    },
    30_000,
  );
});

describe("sync fence, denial thrash, remote data, inspect ids", () => {
  test.serial("emit --if-state fence ok, invalid token, caps token rejected", async () => {
    const query = await invoke("query", { view: "orders" });
    const token = /"sync_token":"([^"]+)"/.exec(outcomeText(query))?.[1] ?? /"token":"([^"]+)"/.exec(outcomeText(query))?.[1] ?? "";
    expect(token.length).toBeGreaterThan(0);
    const fenced = await invoke("emit", { target: "order:o7.open", payload: JSON.stringify({ id: "o7", amount: 7 }) }, { ifState: token });
    expect(outcomeText(fenced)).toContain("E_HIDDEN_TARGET");
    const invalid = await invoke(
      "emit",
      { target: "order:o8.open", payload: JSON.stringify({ id: "o8", amount: 8 }) },
      { ifState: "not-a-real-token" },
    );
    expect(outcomeText(invalid)).toContain("ERROR");
    const caps = await invoke("status", { caps: true });
    const capsToken = /"sync_token":"([^"]+)"/.exec(outcomeText(caps))?.[1] ?? /"token":"([^"]+)"/.exec(outcomeText(caps))?.[1] ?? "";
    if (capsToken.length > 0) {
      const capsFenced = await invoke(
        "emit",
        { target: "order:o9.open", payload: JSON.stringify({ id: "o9", amount: 9 }) },
        { ifState: capsToken },
      );
      expect(outcomeText(capsFenced).length).toBeGreaterThan(0);
    }
  });

  test.serial("repeated denials for root-only view eventually conflict or stay typed errors", async () => {
    const grant = await run(
      asRoot({
        verb: "permit",
        positional: ["grant"],
        options: { rights: ["view:starter"], principal: "agent", turn_budget: 100, scope_key: "tenant_a" },
      }),
    );
    const scopedToken = String(grant.data["token"] ?? grant.data["permit_token"] ?? "");
    expect(scopedToken.length).toBeGreaterThan(0);
    let last = "";
    for (let i = 0; i < 12; i++) {
      last = outcomeText(await invoke("query", { view: "orders" }, {}, scopedToken));
      if (last.includes("CONFLICT") || last.includes("THRASH")) break;
    }
    expect(last).toContain("ERROR");
  });

  test.serial("inspect turn/corr/session/permit ids from turns view", async () => {
    const turns = await invoke("query", { view: "turns", params: JSON.stringify({ limit: 5 }) });
    const text = outcomeText(turns);
    const turnId = /"turn_id":"([^"]+)"/.exec(text)?.[1];
    const corrId = /"corr_id":"([^"]+)"/.exec(text)?.[1];
    if (turnId !== undefined) expect(outcomeText(await invoke("inspect", { target: turnId }))).toContain("OK");
    if (corrId !== undefined) expect(outcomeText(await invoke("inspect", { target: corrId }))).toContain("OK");
    expect(outcomeText(await invoke("inspect", { target: "session:cov-session" }))).toContain("OK");
    const list = await run(asRoot({ verb: "permit", positional: ["list"], options: {} }));
    const ids = Array.isArray(list.data["ids"]) ? list.data["ids"].filter((v): v is string => typeof v === "string") : [];
    if (ids[0] !== undefined) expect(outcomeText(await invoke("inspect", { target: ids[0] }))).toContain("OK");
  });

  test.serial("remote-mode data backup/blob-get return client files; blob-put rejected", async () => {
    const remoteCtx = ctxFor(ws, { mode: "remote" });
    const backup = await dispatchVerb(
      remoteCtx,
      { verb: "data", positional: ["backup", "backups-remote"], options: { permit: rootToken } },
      noRpc,
    );
    expect(backup.ok).toBe(true);
    expect(Object.keys(backup.clientFiles ?? {}).length).toBeGreaterThan(0);
    writeFileSync(join(ws, "remote-blob.json"), JSON.stringify({ remote: true }));
    expect(
      await codeOf(
        dispatchVerb(
          remoteCtx,
          { verb: "data", positional: ["blob-put", "remote-blob.json"], options: { permit: rootToken, mime: "application/json" } },
          noRpc,
        ),
      ),
    ).toContain("E_");
    rmSync(join(ws, "remote-blob.json"), { force: true });
    rmSync(join(ws, "backups-remote"), { recursive: true, force: true });
  });
});
