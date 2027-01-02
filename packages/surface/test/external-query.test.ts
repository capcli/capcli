import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ServerSupervisor, openEngineStore, syncInstanceConfigFromFile } from "@capcli/engine";
import type { JcsObject, QueryRouteRequest, QueryRouteResult } from "@capcli/protocol";
import { dispatchVerb } from "../src/dispatch.wire.js";
import { runInitVerb } from "../src/init.wire.js";
import type { SurfaceContext } from "../src/surface.types.js";
import { withLocalTransportApp } from "../src/transport.wire.js";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const GRAPH_VIEW = `
import { externalView, int, s } from "@capcli/sdk";
export default externalView("graph", "impact")
  .doc("Transitive outbound graph impact traversal")
  .taint_policy("clean_only")
  .params(s.object({ root: s.string() }))
  .row(s.object({ id: s.string(), depth: s.int(), title: s.string() }))
  .sim_mock([{ id: "n2", depth: int(1), title: "Downstream" }])
  .build();
`;

let ws = "";
let ctx: SurfaceContext;
let rootToken = "";
const seenReqs: QueryRouteRequest[] = [];
let providerTaint: "clean" | "untrusted" = "clean";

const supervisor: ServerSupervisor = {
  state_dir: "",
  token: "fake-token",
  projections: async () => [{ id: "graph", status: "up", lag_commit_seq: 0, quarantined_count: 0, degraded: false }],
  query_route: async (req): Promise<QueryRouteResult> => {
    seenReqs.push(req);
    return {
      items: [{ id: "n2", depth: 1, title: "Downstream" }],
      pagination: { has_more: true, next_cursor: "cursor-2" },
      read_epoch: 99,
      taint: providerTaint,
      degraded: true,
      quarantined_count: 3,
      stale_snapshot: true,
    };
  },
  repair: async () => ({ rebuilt: true, high_water_commit_seq: 99, quarantined_count: 0 }),
  vault_scan: async () => ({ leaked: false }),
  vault_secret_set: async (ref) => ({ vault_ref: ref, set: true, vault_backend: "plaintext", source: "vault_file" }),
  vault_reload: async (refs) => ({ reloaded_count: refs.length, vault_backend: "plaintext", env_sourced_refs: [] }),
  vault_check: async (refs) => ({ ok: true, checked_count: refs.length }),
  server_config: () => undefined,
  profile: "embedded",
  sql_view_query: async () => ({
    items: [],
    pagination: { has_more: false, next_cursor: null },
    view_sha256: "0".repeat(64),
    result_sha256: "0".repeat(64),
    read_epoch: 0,
    taint: "clean" as const,
  }),
  restart_server: async () => undefined,
  stop: async () => undefined,
};

const noRpc = {
  invoke_control_verb: async (): Promise<never> => {
    throw new Error("no rpc in external query test");
  },
};

const invokeQuery = async (params: JcsObject, after?: string): Promise<string> =>
  JSON.stringify(
    await withLocalTransportApp(ctx, { permit_token: rootToken, headers: {}, is_tty: false }, async (app) =>
      app.invoke({
        command: "query",
        args: { view: "graph.impact", params: JSON.stringify(params) },
        sync: { format: "json", ...(after !== undefined ? { after } : {}) },
        headers: {},
        traceId: "ext-query-trace",
      }),
    ),
  );

beforeAll(async () => {
  ws = mkdtempSync(join(tmpdir(), "capcli-extquery-"));
  roots.push(ws);
  const stateDir = join(ws, ".capcli");
  ctx = {
    mode: "local",
    workspace_dir: ws,
    state_dir: stateDir,
    store_path: join(stateDir, "private", "capcli.db"),
    is_tty: false,
    host_uid: process.getuid?.(),
    supervisor: { ...supervisor, state_dir: stateDir },
  };
  const init = await runInitVerb(ctx, { seed: true }, [], noRpc);
  expect(init.ok).toBe(true);
  mkdirSync(join(ws, "contracts", "views"), { recursive: true });
  writeFileSync(join(ws, "contracts", "views", "graph_impact.ts"), GRAPH_VIEW);
  const manifest: Record<string, unknown> = JSON.parse(readFileSync(join(ws, "system.manifest"), "utf8"));
  manifest["view_providers"] = ["graph"];
  writeFileSync(join(ws, "system.manifest"), JSON.stringify(manifest, null, 2));
  rootToken = readFileSync(join(stateDir, "private", "keys", "root.key"), "utf8").trim();
  const verify = await dispatchVerb(ctx, { verb: "verify", positional: [], options: { permit: rootToken, fast: true } }, noRpc);
  expect(verify.ok).toBe(true);
  const apply = await dispatchVerb(ctx, { verb: "apply", positional: [], options: { permit: rootToken } }, noRpc);
  expect(apply.data["outcome"]).toBe("applied");
  const instancePath = join(stateDir, "private", "instance.json");
  const instance: Record<string, unknown> = JSON.parse(readFileSync(instancePath, "utf8"));
  const servers = Array.isArray(instance["servers"]) ? instance["servers"] : [];
  instance["servers"] = [
    ...servers,
    {
      id: "graph",
      kind: "view",
      bin: "private/extensions/graph/entry.js",
      bin_sha256: "c".repeat(64),
      data_dir: "private/servers/graph",
      read_after_write: true,
      max_restart_attempts: 1,
    },
  ];
  writeFileSync(instancePath, JSON.stringify(instance, null, 2));
  const reloadStore = openEngineStore(ctx.store_path, { kind: "bootstrap" });
  try {
    syncInstanceConfigFromFile(reloadStore, stateDir);
  } finally {
    reloadStore.close();
  }
  const status = await dispatchVerb(ctx, { verb: "status", positional: [], options: { permit: rootToken } }, noRpc);
  expect(status.ok).toBe(true);
}, 60_000);

describe("external query route fields", () => {
  test("limit, cursor, max_taint, min_commit_seq propagate to the injected supervisor", async () => {
    seenReqs.length = 0;
    providerTaint = "clean";
    const text = await invokeQuery({ root: "n1", limit: 7 }, "cursor-1");
    expect(text).toContain("Downstream");
    expect(seenReqs).toHaveLength(1);
    const req = seenReqs[0];
    expect(req?.provider).toBe("graph");
    expect(req?.view).toBe("impact");
    expect(req?.limit).toBe(7);
    expect(req?.cursor).toBe("cursor-1");
    expect(req?.max_taint).toBe("clean");
    expect(typeof req?.min_commit_seq).toBe("number");
    expect(req?.min_commit_seq).toBeGreaterThan(0);
    expect(text).toContain('\\"taint\\":\\"clean\\"');
    expect(text).toContain('\\"degraded\\":true');
    expect(text).toContain('\\"quarantined_count\\":3');
    expect(text).toContain('\\"stale_snapshot\\":true');
  });

  test("clean_only view rejects an untrusted provider result", async () => {
    providerTaint = "untrusted";
    try {
      const text = await invokeQuery({ root: "n1" });
      expect(text).toContain("E_TAINT_REJECTED");
      expect(text).not.toContain("Downstream");
    } finally {
      providerTaint = "clean";
    }
  });
});
