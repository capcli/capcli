import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type EngineStore, openEngineStore, readActiveRegistry, readRuntimeMeta, syncInstanceConfigFromFile } from "@capcli/engine";
import { type RegistryJson, canonicalizeJcs, fromEntries, objectEntries } from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import { createSurfaceBusClient } from "../src/bus-client.wire.js";
import { runUpDaemon } from "../src/daemon-boot.wire.js";
import { loadRuntimeSnapshot } from "../src/daemon-runtime.wire.js";
import { dispatchVerb } from "../src/dispatch.wire.js";
import { engineOptionsFor } from "../src/engine-options.wire.js";
import { runInitVerb } from "../src/init.wire.js";
import type { SurfaceContext } from "../src/surface.types.js";

type Profile = "embedded" | "isolated";

interface ParityOutcome {
  readonly profile: Profile;
  readonly vault_leaked: boolean;
  readonly vault_clean_leaked: boolean;
  readonly emit_ok: boolean;
  readonly emit_wait_status: string;
  readonly emit_committed: boolean;
  readonly admit_deduplicated: boolean;
  readonly query_rows: readonly string[];
  readonly outbox_authorized: boolean;
  readonly outbox_unknown_authorized: boolean;
  readonly outbox_unknown_error_code: string;
  readonly bundle_rollback_applied: boolean;
  readonly bundle_forward_applied: boolean;
}

const roots: string[] = [];
let selfExe = "";

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-parity-selfexe-"));
  roots.push(dir);
  const entry = resolve(import.meta.dir, "../../cli/src/bin.wire.ts");
  const built = await Bun.build({ entrypoints: [entry], target: "bun", format: "esm" });
  const output = built.outputs[0];
  if (output === undefined) throw new Error("selfExe bundle failed");
  selfExe = join(dir, "capcli-self.js");
  const text = await output.text();
  writeFileSync(selfExe, text.startsWith("#!") ? text : `#!/usr/bin/env bun\n${text}`);
  chmodSync(selfExe, 0o755);
});

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const noRpc = {
  invokeControlVerb: async (): Promise<never> => {
    throw new Error("no rpc");
  },
};

const must = <T>(value: T | null | undefined, label: string): T => {
  if (value === null || value === undefined) throw new Error(`missing ${label}`);
  return value;
};

const codeOf = (err: unknown): string => {
  const diagnostic: unknown = typeof err === "object" && err !== null ? Reflect.get(err, "diagnostic") : undefined;
  const code: unknown = typeof diagnostic === "object" && diagnostic !== null ? Reflect.get(diagnostic, "code") : undefined;
  return typeof code === "string" ? code : "";
};

const freePort = async (): Promise<number> =>
  new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });

const sleep = async (ms: number): Promise<void> => {
  await new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
};

const orderCell = (summary: string): string => `
import { cell, int, s } from "@capcli/sdk";
export default cell("order").doc("Order parity cell.").summary("${summary}").partitioned("id")
.rights(["io:api.echo"])
.state(s.object({ id: s.string(), status: s.enum(["open"]).index(), amount: s.int() }))
.messages({
 open: { schema: s.object({ id: s.string(), amount: s.int() }), require_clean: true, transitions: [["null","open"],["open","open"]] },
 hook: { schema: s.object({ id: s.string(), amount: s.int() }), require_clean: false, transitions: [["null","open"],["open","open"]] },
 echo_ack: { schema: s.io_reply("api", "echo"), require_clean: false, transitions: [["open","open"]] },
})
.handlers({
 open: ({ctx,payload}) => [ctx.mutate({ id: payload.id, status: "open", amount: payload.amount }), ctx.io("api", "echo", { id: payload.id }, ctx.self("echo_ack"))],
 hook: ({ctx,payload}) => [ctx.mutate({ id: payload.id, status: "open", amount: payload.amount })],
 echo_ack: ({ctx,payload}) => payload.ok ? [] : [ctx.fail(payload.error_code)],
})
.fixtures((f)=>[f.turn({ name:"open_happy", golden:true, state:null, message:"open", payload:{id:"o1",amount:int(5)}, expectEffects:[{kind:"Mutate"},{kind:"Io"}] })])
.build();
`;

const API_RESOURCE = `
import { resource, s } from "@capcli/sdk";
export default resource("api").http({ base_url_ref: "endpoint://api_base", auth: { type: "bearer", vault_ref: "vault://api_sk" }, rate_limit: { calls_per_min: 600, calls_per_month: 100000 } })
.operations({ echo: { method: "POST", path: "/echo", delivery: "idempotent", idempotency_header: "Idempotency-Key", req: s.object({ id: s.string() }), res: s.object({ id: s.string() }), sim_mock: { id: "sim" } } })
.webhook({ signature_header: "x-sig", scheme: "hmac_sha256", vault_ref: "vault://api_whsec", tolerance_seconds: 300, target: "order.hook", scope_key_from: "$.scope_key", partition_key_from: "$.id", payload_map: { id: "$.id", amount: "$.amount" } })
.build();
`;

const ORDERS_VIEW =
  "SELECT partition_key, scope_key, json_extract(json_state,'$.status') AS status, CAST(json_extract(json_state,'$.amount') AS INTEGER) AS amount FROM cells WHERE cell_type='order' AND deleted_at IS NULL AND (:scope_key='*' OR scope_key=:scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit\n";

const schemaHashOf = (registry: RegistryJson): string =>
  sha256Hex(
    canonicalizeJcs({
      cells: fromEntries(
        objectEntries(registry.cells).map(([cellId, cell]) => [cellId, { schema_ver: cell.schema_ver, state_schema: cell.state_schema }]),
      ),
      views: fromEntries(objectEntries(registry.views).map(([viewId, view]) => [viewId, view.columns])),
      external_views: fromEntries(
        objectEntries(registry.external_views ?? {}).map(([key, spec]) => [key, { params: spec.params, row: spec.row }]),
      ),
    }),
  );

interface Workspace {
  readonly ws: string;
  readonly ctx: SurfaceContext;
  readonly rootToken: string;
}

const initWorkspace = async (profile: Profile): Promise<Workspace> => {
  const ws = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), `capcli-parity-${profile}-`));
  roots.push(ws);
  const ctx: SurfaceContext = {
    mode: "local",
    workspaceDir: ws,
    stateDir: join(ws, ".capcli"),
    storePath: join(ws, ".capcli", "private", "capcli.db"),
    isTty: false,
    hostUid: process.getuid?.(),
    selfExe,
  };
  await runInitVerb(ctx, { env: "sim", seed: true }, [], noRpc);
  writeFileSync(join(ws, "cells", "order.ts"), orderCell("Orders v1"));
  writeFileSync(join(ws, "views", "orders.sql"), ORDERS_VIEW);
  mkdirSync(join(ws, "resources"), { recursive: true });
  writeFileSync(join(ws, "resources", "api.ts"), API_RESOURCE);
  const instancePath = join(ctx.stateDir, "private", "instance.json");
  const parsed: unknown = JSON.parse(readFileSync(instancePath, "utf8"));
  if (typeof parsed !== "object" || parsed === null) throw new Error("instance config must be an object");
  writeFileSync(instancePath, `${JSON.stringify({ ...parsed, profile, servers: [] }, null, 2)}\n`);
  const syncStore = openEngineStore(ctx.storePath, { kind: "bootstrap", mustExist: true });
  try {
    syncInstanceConfigFromFile(syncStore, ctx.stateDir);
  } finally {
    syncStore.close();
  }
  const rootToken = readFileSync(join(ws, ".capcli", "private", "keys", "root.key"), "utf8").trim();
  return { ws, ctx, rootToken };
};

const applyBundle = async (space: Workspace, store: EngineStore): Promise<{ readonly sha: string; readonly registry: RegistryJson }> => {
  const verify = await dispatchVerb(
    space.ctx,
    { verb: "verify", positional: [], options: { permit: space.rootToken, fast: true } },
    noRpc,
    store,
  );
  expect(verify.ok).toBe(true);
  const apply = await dispatchVerb(space.ctx, { verb: "apply", positional: [], options: { permit: space.rootToken } }, noRpc, store);
  expect(apply.data["outcome"]).toBe("applied");
  return {
    sha: must(readRuntimeMeta(store).active_bundle_sha, "active bundle sha"),
    registry: must(readActiveRegistry(store), "active registry"),
  };
};

const runParity = async (profile: Profile): Promise<ParityOutcome> => {
  const space = await initWorkspace(profile);
  if (profile === "isolated" && process.platform === "win32") {
    const store = openEngineStore(space.ctx.storePath, {
      kind: "existing",
      workspaceDir: space.ws,
      stateDir: space.ctx.stateDir,
      requestedEnv: "sim",
    });
    const port = await freePort();
    const attempt = await runUpDaemon(store, {
      env: "sim",
      workspaceDir: space.ws,
      stateDir: space.ctx.stateDir,
      webhookAddr: `127.0.0.1:${port}`,
      selfExe,
    }).then(
      async (handle) => {
        await handle.stop();
        return "BOOTED";
      },
      (err: unknown) => codeOf(err),
    );
    store.close();
    expect(attempt).toBe("E_SANDBOX_UNAVAILABLE");
    throw new Error("isolated profile unavailable on Windows: E_SANDBOX_UNAVAILABLE");
  }
  const store = openEngineStore(space.ctx.storePath, {
    kind: "existing",
    workspaceDir: space.ws,
    stateDir: space.ctx.stateDir,
    requestedEnv: "sim",
  });
  const port = await freePort();
  const handle = await runUpDaemon(store, {
    env: "sim",
    workspaceDir: space.ws,
    stateDir: space.ctx.stateDir,
    webhookAddr: `127.0.0.1:${port}`,
    selfExe,
  });
  try {
    const bus = createSurfaceBusClient(space.ctx.stateDir);
    const secret = "parity-secret-value-0123456789";
    await bus.vaultSecretSet({ vault_ref: "vault://api_sk", secret });
    await bus.vaultSecretSet({ vault_ref: "vault://api_whsec", secret: "parity-webhook-secret-0123456789" });
    const v1 = await applyBundle(space, store);
    writeFileSync(join(space.ws, "cells", "order.ts"), orderCell("Orders v2"));
    const v2 = await applyBundle(space, store);
    expect(v2.sha).not.toBe(v1.sha);
    const grant = await dispatchVerb(
      space.ctx,
      {
        verb: "permit",
        positional: ["grant"],
        options: { permit: space.rootToken, rights: ["emit:order.hook"], webhook: "api", taint: "untrusted", scope_key: "*" },
      },
      noRpc,
      store,
    );
    expect(grant.ok).toBe(true);
    const leak = await bus.vaultScan({ text: `leak ${secret} here` });
    expect(leak.leaked).toBe(true);
    expect(leak.redacted ?? "").not.toContain(secret);
    const clean = await bus.vaultScan({ text: "nothing sensitive here" });
    expect(clean.leaked).toBe(false);
    const emitCtx: SurfaceContext = { ...space.ctx, endpoint: handle.rpcEndpoint };
    const emitOrder = async (id: string, amount: number, wait: boolean): Promise<Record<string, unknown>> => {
      const emit = await dispatchVerb(
        emitCtx,
        {
          verb: "emit",
          positional: [`order:${id}.open`, JSON.stringify({ id, amount })],
          options: { permit: space.rootToken, wait },
        },
        noRpc,
        store,
      );
      expect(emit.ok).toBe(true);
      return emit.data;
    };
    const emitData = await emitOrder("o1", 5, true);
    expect(emitData["wait_status"]).toBe("settled");
    expect(typeof emitData["commit_seq"]).toBe("number");
    const admitted = await bus.webhookAdmit({
      resource_id: "api",
      target: "order:o2.hook",
      payload: { id: "o2", amount: 7 },
      scope_key: "*",
      signal_id: `parity-admit-${profile}`,
      now_ms: Date.now(),
    });
    expect(admitted.deduplicated).toBe(false);
    const ordersDef = must(loadRuntimeSnapshot(store, space.ctx.stateDir).viewDefs["orders"], "orders view def");
    const queryRows = async (): Promise<readonly string[]> => {
      const envelope = await must(
        engineOptionsFor(store, space.ctx.stateDir).sqlViewQuery,
        "sqlViewQuery",
      )({ def: ordersDef, scope_key: "*", params: {} }).catch((err: unknown) => {
        if (codeOf(err) === "E_IO_UPSTREAM") return null;
        throw err;
      });
      if (envelope === null) return [];
      return envelope.items.map((item) => `${String(item["partition_key"])}:${String(item["status"])}:${String(item["amount"])}`).sort();
    };
    let rows: readonly string[] = [];
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      rows = await queryRows();
      if (rows.includes("o1:open:5") && rows.includes("o2:open:7")) break;
      await sleep(100);
    }
    expect(rows).toContain("o1:open:5");
    expect(rows).toContain("o2:open:7");
    let authorized = false;
    for (let attempt = 0; attempt < 6 && !authorized; attempt += 1) {
      await emitOrder(`o${attempt + 3}`, attempt, false);
      for (let poll = 0; poll < 200; poll += 1) {
        const claimed = await bus.outboxClaim({ resource_ids: ["api"], limit: 1 });
        const lease = claimed.leases[0];
        if (lease !== undefined) {
          const decision = await bus.outboxAuthorize({ io_id: lease.io_id });
          expect(decision.authorized).toBe(true);
          authorized = decision.authorized;
          await bus.outboxComplete({
            io_id: lease.io_id,
            attempts: lease.attempts,
            leased_until: lease.leased_until,
            status: "done",
            reply_payload: { ok: true, data: { id: "sim" } },
          });
          break;
        }
        await sleep(10);
      }
    }
    expect(authorized).toBe(true);
    const unknown = await bus.outboxAuthorize({ io_id: "parity-missing-io" });
    expect(unknown.authorized).toBe(false);
    expect(unknown.error_code).toBe("E_CONTRACT_VIOLATION");
    const rollback = await bus.bundleSwap({ bundle_sha256: v1.sha, direction: "rollback", schema_hash: schemaHashOf(v1.registry) });
    expect(rollback.to_sha).toBe(v1.sha);
    expect(rollback.from_sha).toBe(v2.sha);
    expect(rollback.direction).toBe("rollback");
    expect(readRuntimeMeta(store).active_bundle_sha).toBe(v1.sha);
    const forward = await bus.bundleSwap({ bundle_sha256: v2.sha, direction: "forward", schema_hash: schemaHashOf(v2.registry) });
    expect(forward.to_sha).toBe(v2.sha);
    expect(forward.from_sha).toBe(v1.sha);
    expect(forward.direction).toBe("forward");
    expect(forward.commit_seq).toBeGreaterThan(rollback.commit_seq);
    expect(readRuntimeMeta(store).active_bundle_sha).toBe(v2.sha);
    return {
      profile,
      vault_leaked: leak.leaked,
      vault_clean_leaked: clean.leaked,
      emit_ok: true,
      emit_wait_status: String(emitData["wait_status"]),
      emit_committed: typeof emitData["commit_seq"] === "number",
      admit_deduplicated: admitted.deduplicated,
      query_rows: rows.filter((row) => row.startsWith("o1:") || row.startsWith("o2:")),
      outbox_authorized: authorized,
      outbox_unknown_authorized: unknown.authorized,
      outbox_unknown_error_code: unknown.error_code ?? "",
      bundle_rollback_applied: rollback.to_sha === v1.sha,
      bundle_forward_applied: forward.to_sha === v2.sha,
    };
  } finally {
    await handle.stop();
    store.close();
  }
};

describe("cross-mode parity", () => {
  test("admit, emit, query, vault.scan, outbox.authorize, bundle.swap match across embedded and isolated", async () => {
    const embedded = await runParity("embedded");
    if (process.platform === "win32") {
      await expect(runParity("isolated")).rejects.toThrow("E_SANDBOX_UNAVAILABLE");
      expect(embedded.profile).toBe("embedded");
      return;
    }
    const isolated = await runParity("isolated");
    const { profile: _embeddedProfile, ...embeddedOutcome } = embedded;
    const { profile: _isolatedProfile, ...isolatedOutcome } = isolated;
    expect(isolatedOutcome).toEqual(embeddedOutcome);
  }, 300_000);
});
