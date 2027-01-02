import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EngineStore, type ServerSupervisor, openEngineStore } from "@capcli/engine";
import { type JcsObject, type QueryRouteResult, utf8Bytes } from "@capcli/protocol";
import { type SqliteSession, openSqliteDatabase, zstdCompressBytes } from "@capcli/runtime";
import { handleDaemonControlVerb } from "../src/daemon-control.wire.js";
import { dispatchVerb } from "../src/dispatch.wire.js";
import { runInitVerb } from "../src/init.wire.js";
import type { LocalSurfaceContext, SurfaceContext } from "../src/surface.types.js";

const inImmediateTxn = (store: { readonly db_path: string }, fn: (db: SqliteSession) => void): void => {
  const db = openSqliteDatabase(store.db_path, { pragmas: { busyTimeoutMs: 500 } });
  try {
    db.session.transaction(() => fn(db.session));
  } finally {
    db.close();
  }
};

const roots: string[] = [];
const savedEnv = new Map<string, string | undefined>();
const setEnv = (key: string, value: string): void => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  process.env[key] = value;
};
afterAll(() => {
  store?.close();
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const tempWs = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-fsext-"));
  roots.push(dir);
  return dir;
};
const fakeSupervisor = (stateDir: string): ServerSupervisor => ({
  state_dir: stateDir,
  token: "fake-token",
  projections: async () => [],
  query_route: async (): Promise<QueryRouteResult> => ({
    items: [],
    pagination: { has_more: false, next_cursor: null },
    read_epoch: 0,
    taint: "clean",
  }),
  repair: async () => ({ rebuilt: true, high_water_commit_seq: 0, quarantined_count: 0 }),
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
});
const ctxFor = (ws: string): LocalSurfaceContext => ({
  mode: "local",
  workspace_dir: ws,
  state_dir: join(ws, ".capcli"),
  store_path: join(ws, ".capcli", "private", "capcli.db"),
  is_tty: false,
  host_uid: process.getuid?.(),
  supervisor: fakeSupervisor(join(ws, ".capcli")),
});
const noRpc = {
  invoke_control_verb: async (): Promise<never> => {
    throw new Error("no rpc in fs-ext control test");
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
const rec = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
const arr = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const entriesOf = (data: JcsObject): readonly Record<string, unknown>[] => arr(data["entries"]).map(rec);
const rowKeys = (entries: readonly Record<string, unknown>[]): string[] =>
  entries.map((e) => `${String(e["cell_type"])}:${String(e["scope_key"])}:${String(e["partition_key"])}`);

const DOC_CELL = `
import { cell, int, s } from "@capcli/sdk";
export default cell("doc").doc("Tenant document cell.").summary("Docs v1").partitioned("id")
.meta("fs", "docs").meta("fs_readonly", false)
.state(s.object({
  id: s.string(),
  title: s.string(),
  secret_token: s.string().secret(),
  owner: s.ref("note"),
  profile: s.object({ bio: s.string().noise(), stamp: s.int().volatile(), deep: s.object({ flag: s.boolean() }) }),
  tags: s.array(s.string()),
}))
.messages({
  put: { schema: s.object({ id: s.string(), title: s.string(), secret_token: s.string().secret() }), require_clean: true, transitions: [["null","open"],["open","open"]] },
  remove: { schema: s.object({ id: s.string() }), require_clean: true, require_right: "emit:doc.remove", transitions: [["open","null"]] },
})
.handlers({
  put: ({ctx,payload}) => [ctx.mutate({ id: payload.id, title: payload.title, secret_token: payload.secret_token, owner: "n1", profile: { bio: "", stamp: int(0), deep: { flag: true } }, tags: [] })],
  remove: ({ctx}) => [ctx.delete()],
})
.fixtures((f)=>[f.turn({ name:"put_happy", golden:true, state:null, message:"put", payload:{id:"fixture-marker-xyz",title:"fixture-title-xyz",secret_token:"fixture-secret-xyz"}, expect_effects:[{kind:"Mutate"}] })])
.build();
`;
const NOTE_CELL = `
import { cell, s } from "@capcli/sdk";
export default cell("note").doc("Tenant note cell.").summary("Notes").partitioned("id")
.state(s.object({ id: s.string(), body: s.string() }))
.messages({ put: { schema: s.object({ id: s.string() }), require_clean: true, transitions: [["null","open"],["open","open"]] } })
.handlers({ put: ({ctx,payload}) => [ctx.mutate({ id: payload.id, body: "note-body" })] })
.fixtures((f)=>[f.turn({ name:"put_happy", golden:true, state:null, message:"put", payload:{id:"n0"}, expect_effects:[{kind:"Mutate"}] })])
.build();
`;
const API_RESOURCE = `
import { resource, s } from "@capcli/sdk";
export default resource("api").http({ base_url_ref: "endpoint://api_base", auth: { type: "bearer", vault_ref: "vault://api_sk" }, rate_limit: { calls_per_min: 60, calls_per_month: 1000 } })
.operations({ echo: { method: "POST", path: "/echo", delivery: "idempotent", idempotency_header: "Idempotency-Key", req: s.object({ id: s.string() }), res: s.object({ id: s.string() }), sim_mock: { id: "sim" } } })
.webhook({ signature_header: "x-sig", scheme: "hmac_sha256", vault_ref: "vault://api_whsec", tolerance_seconds: 300, target: "note.put", scope_key_from: "$.scope_key", partition_key_from: "$.id", payload_map: { id: "$.id" } })
.build();
`;
const DOCS_VIEW =
  "SELECT partition_key, scope_key, json_extract(json_state,'$.title') AS title FROM cells WHERE cell_type='doc' AND deleted_at IS NULL AND (:scope_key='*' OR scope_key=:scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit\n";
const PENDING_VIEW = "SELECT id, status FROM pending_applies WHERE (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit\n";

let ws = "";
let ctx: SurfaceContext;
let store: EngineStore | undefined;
let rootToken = "";
let journalToken = "";
let emitOnlyToken = "";
let viewerToken = "";
let seqBeforeCutover = 0;

const control = (verb: string, payload: JcsObject, token: string) => {
  if (store === undefined) throw new Error("store not open");
  return handleDaemonControlVerb({ verb, payload, token, activeStore: store, ctx, stopFn: undefined });
};

interface SeedRow {
  readonly cellType: string;
  readonly scopeKey: string;
  readonly partitionKey: string;
  readonly taint: "clean" | "untrusted";
  readonly state: Record<string, unknown>;
  readonly journalState: Record<string, unknown> | null;
  readonly deletedAt: number | null;
  readonly epoch: number;
}

const docState = (id: string, title: string, secret: string): Record<string, unknown> => ({
  id,
  title,
  secret_token: secret,
  owner: "n1",
  profile: { bio: "bio", stamp: 7, deep: { flag: true } },
  tags: ["t1"],
});

const seedRows = (target: EngineStore): void => {
  const rows: readonly SeedRow[] = [
    {
      cellType: "doc",
      scopeKey: "tenant_a",
      partitionKey: "a1",
      taint: "clean",
      state: docState("a1", "Alpha", "raw-secret-xyz"),
      journalState: docState("a1", "Alpha", "[REDACTED]"),
      deletedAt: null,
      epoch: 1,
    },
    {
      cellType: "doc",
      scopeKey: "tenant_a",
      partitionKey: "a2",
      taint: "clean",
      state: docState("a2", "Beta", "raw-secret-a2"),
      journalState: docState("a2", "Beta", "[REDACTED]"),
      deletedAt: null,
      epoch: 1,
    },
    {
      cellType: "doc",
      scopeKey: "tenant_a",
      partitionKey: "a3",
      taint: "clean",
      state: docState("a3", "Gamma", "raw-secret-a3"),
      journalState: docState("a3", "Gamma", "[REDACTED]"),
      deletedAt: null,
      epoch: 1,
    },
    {
      cellType: "note",
      scopeKey: "tenant_a",
      partitionKey: "n1",
      taint: "clean",
      state: { id: "n1", body: "note-body" },
      journalState: { id: "n1", body: "note-body" },
      deletedAt: null,
      epoch: 1,
    },
    {
      cellType: "doc",
      scopeKey: "tenant_b",
      partitionKey: "b1",
      taint: "clean",
      state: docState("b1", "TenantB", "raw-secret-b1"),
      journalState: docState("b1", "TenantB", "[REDACTED]"),
      deletedAt: null,
      epoch: 1,
    },
    {
      cellType: "doc",
      scopeKey: "tenant_a",
      partitionKey: "a5",
      taint: "clean",
      state: docState("a5", "CleanFirst", "raw-secret-a5"),
      journalState: docState("a5", "CleanFirst", "[REDACTED]"),
      deletedAt: null,
      epoch: 1,
    },
    {
      cellType: "doc",
      scopeKey: "tenant_a",
      partitionKey: "a5",
      taint: "untrusted",
      state: docState("a5", "poison-bytes-xyz", "raw-secret-a5"),
      journalState: docState("a5", "poison-bytes-xyz", "[REDACTED]"),
      deletedAt: null,
      epoch: 2,
    },
    {
      cellType: "doc",
      scopeKey: "tenant_a",
      partitionKey: "a4",
      taint: "clean",
      state: docState("a4", "Doomed", "raw-secret-a4"),
      journalState: docState("a4", "Doomed", "[REDACTED]"),
      deletedAt: null,
      epoch: 1,
    },
    {
      cellType: "doc",
      scopeKey: "tenant_a",
      partitionKey: "a4",
      taint: "clean",
      state: docState("a4", "Doomed", "raw-secret-a4"),
      journalState: null,
      deletedAt: 5_000,
      epoch: 2,
    },
  ];
  inImmediateTxn(target, (db) => {
    let n = 0;
    for (const row of rows) {
      n += 1;
      db.run("UPDATE runtime_meta SET write_seq = write_seq + 1, commit_seq = commit_seq + 1 WHERE id = 1");
      const seq = db.get<{ commit_seq: number }>("SELECT commit_seq FROM runtime_meta WHERE id = 1")?.commit_seq ?? 0;
      db.run(
        "INSERT INTO journal (turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json, prefetched_json, ctx_ts, outcome, duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts, commit_seq, state_epoch, schema_ver, taint, deleted_at, post_state_zst) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '{}', NULL, NULL, ?, 'committed', 1, 1, 1, NULL, NULL, '[]', '[]', ?, ?, ?, 1, ?, ?, ?)",
        [
          `turn_seed_${n}`,
          `sig_seed_${n}`,
          `corr_seed_${n}`,
          `${row.cellType}.put`,
          row.cellType,
          row.partitionKey,
          row.scopeKey,
          "perm_seed",
          1_000 + n,
          1_000 + n,
          seq,
          row.epoch,
          row.taint,
          row.deletedAt,
          row.journalState === null ? null : zstdCompressBytes(utf8Bytes(JSON.stringify(row.journalState))),
        ],
      );
      db.run(
        "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, deleted_at, last_ts) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?) ON CONFLICT(cell_type, scope_key, partition_key) DO UPDATE SET state_epoch=excluded.state_epoch, taint=excluded.taint, json_state=excluded.json_state, status=excluded.status, deleted_at=excluded.deleted_at, last_ts=excluded.last_ts",
        [
          row.cellType,
          row.scopeKey,
          row.partitionKey,
          row.epoch,
          row.taint,
          JSON.stringify(row.state),
          row.deletedAt !== null ? "deleted" : "active",
          row.deletedAt,
          1_000 + n,
        ],
      );
    }
  });
};

const grant = async (rights: readonly string[], scopeKey: string): Promise<string> => {
  const result = await dispatchVerb(
    ctx,
    {
      verb: "permit",
      positional: ["grant"],
      options: { permit: rootToken, rights: [...rights], principal: "agent", turn_budget: 500, scope_key: scopeKey },
    },
    noRpc,
  );
  expect(result.ok).toBe(true);
  const token = result.data["token"];
  if (typeof token !== "string" || token.length === 0) throw new Error("grant returned no token");
  return token;
};

const openStore = (): EngineStore => openEngineStore(ctx.store_path, { kind: "existing", workspace_dir: ws, state_dir: ctx.state_dir });

beforeAll(async () => {
  setEnv("CAPCLI_SECRET_V2_6170695F736B", "testsecret");
  setEnv("CAPCLI_SECRET_V2_6170695F7768736563", "whsec");
  ws = tempWs();
  ctx = ctxFor(ws);
  const init = await runInitVerb(ctx, { seed: true }, [], noRpc);
  expect(init.ok).toBe(true);
  mkdirSync(join(ws, "resources"), { recursive: true });
  writeFileSync(join(ws, "cells", "doc.ts"), DOC_CELL);
  writeFileSync(join(ws, "cells", "note.ts"), NOTE_CELL);
  writeFileSync(join(ws, "views", "docs.sql"), DOCS_VIEW);
  writeFileSync(join(ws, "views", "pending.sql"), PENDING_VIEW);
  writeFileSync(join(ws, "resources", "api.ts"), API_RESOURCE);
  rootToken = readFileSync(join(ws, ".capcli", "private", "keys", "root.key"), "utf8").trim();
  const verify = await dispatchVerb(ctx, { verb: "verify", positional: [], options: { permit: rootToken, fast: true } }, noRpc);
  expect(verify.ok).toBe(true);
  const apply = await dispatchVerb(ctx, { verb: "apply", positional: [], options: { permit: rootToken } }, noRpc);
  expect(apply.data["outcome"]).toBe("applied");
  journalToken = await grant(["view:journal"], "tenant_a");
  emitOnlyToken = await grant(["emit:doc.put"], "tenant_a");
  viewerToken = await grant(["view:docs", "view:pending"], "tenant_a");
  store = openStore();
  seedRows(store);
  const tailBefore = await control("log.tail", {}, journalToken);
  seqBeforeCutover = Number(tailBefore.data["high_water_commit_seq"]);
  expect(seqBeforeCutover).toBeGreaterThan(0);
  store.close();
  store = undefined;
  writeFileSync(join(ws, "cells", "doc.ts"), DOC_CELL.replace("Docs v1", "Docs v2"));
  const verify2 = await dispatchVerb(ctx, { verb: "verify", positional: [], options: { permit: rootToken, fast: true } }, noRpc);
  expect(verify2.ok).toBe(true);
  const bundleSha2 = verify2.data["bundle_sha256"];
  if (typeof bundleSha2 !== "string") throw new Error("verify returned no bundle_sha256");
  const apply2 = await dispatchVerb(ctx, { verb: "apply", positional: [bundleSha2], options: { permit: rootToken } }, noRpc);
  expect(apply2.data["outcome"]).toBe("applied");
  store = openStore();
}, 120_000);

describe("log.snapshot + log.tail control verbs", () => {
  test("tenant isolation: scope escape rejected, own scope only, root reads all", async () => {
    for (const verb of ["log.snapshot", "log.tail"]) {
      expect(await codeOf(control(verb, { scope_key: "tenant_b" }, journalToken))).toContain("E_SCOPE_DENIED");
      expect(await codeOf(control(verb, { scope_key: "*" }, journalToken))).toContain("E_SCOPE_DENIED");
    }
    const snapshot = await control("log.snapshot", {}, journalToken);
    expect(snapshot.state_modified).toBe(false);
    expect(rowKeys(entriesOf(snapshot.data))).not.toContain("doc:tenant_b:b1");
    expect(JSON.stringify(snapshot.data)).not.toContain("TenantB");
    const tail = await control("log.tail", {}, journalToken);
    expect(tail.state_modified).toBe(false);
    expect(JSON.stringify(tail.data)).not.toContain("TenantB");
    const rootSnapshot = await control("log.snapshot", {}, rootToken);
    expect(rowKeys(entriesOf(rootSnapshot.data))).toContain("doc:tenant_b:b1");
    expect(rowKeys(entriesOf(rootSnapshot.data))).toContain("doc:tenant_a:a1");
    const rootScoped = await control("log.snapshot", { scope_key: "tenant_b" }, rootToken);
    expect(rowKeys(entriesOf(rootScoped.data))).toEqual(["doc:tenant_b:b1"]);
  });

  test("missing view:journal denied on both log verbs", async () => {
    expect(await codeOf(control("log.snapshot", {}, emitOnlyToken))).toContain("E_PERMISSION_DENIED");
    expect(await codeOf(control("log.tail", {}, emitOnlyToken))).toContain("E_PERMISSION_DENIED");
    expect(await codeOf(control("log.snapshot", {}, viewerToken))).toContain("E_PERMISSION_DENIED");
  });

  test("default clean taint wall: snapshot omits untrusted, tail evicts with null post_state", async () => {
    const snapshot = await control("log.snapshot", {}, journalToken);
    expect(rowKeys(entriesOf(snapshot.data))).not.toContain("doc:tenant_a:a5");
    expect(JSON.stringify(snapshot.data)).not.toContain("poison-bytes-xyz");
    const tail = await control("log.tail", {}, journalToken);
    const flip = entriesOf(tail.data).filter((e) => e["partition_key"] === "a5");
    expect(flip).toHaveLength(2);
    expect(flip[1]?.["taint"]).toBe("untrusted");
    expect(flip[1]?.["post_state"]).toBeNull();
    expect(JSON.stringify(tail.data)).not.toContain("poison-bytes-xyz");
    const fullSnapshot = await control("log.snapshot", { max_taint: "untrusted" }, journalToken);
    expect(rowKeys(entriesOf(fullSnapshot.data))).toContain("doc:tenant_a:a5");
    expect(JSON.stringify(fullSnapshot.data)).toContain("poison-bytes-xyz");
    const fullTail = await control("log.tail", { max_taint: "untrusted" }, journalToken);
    const fullFlip = entriesOf(fullTail.data).filter((e) => e["partition_key"] === "a5");
    expect(fullFlip[1]?.["post_state"]).not.toBeNull();
    expect(JSON.stringify(fullTail.data)).toContain("poison-bytes-xyz");
  });

  test("secret raw value absent from snapshot, tail, bundle.schema", async () => {
    const snapshot = await control("log.snapshot", { max_taint: "untrusted" }, journalToken);
    const tail = await control("log.tail", { max_taint: "untrusted" }, journalToken);
    const schema = await control("bundle.schema", {}, journalToken);
    for (const data of [snapshot.data, tail.data, schema.data]) {
      const text = JSON.stringify(data);
      expect(text).not.toContain("raw-secret-xyz");
      expect(text).not.toContain("raw-secret-a2");
      expect(text).not.toContain("raw-secret-b1");
    }
    expect(JSON.stringify(snapshot.data)).toContain("[REDACTED]");
  });

  test("deleted tombstone and bundle_changed reach tenant tailer", async () => {
    const tail = await control("log.tail", {}, journalToken);
    const tombstone = entriesOf(tail.data).find((e) => e["partition_key"] === "a4" && e["deleted_at"] !== null);
    expect(tombstone?.["deleted_at"]).toBe(5_000);
    expect(tombstone?.["post_state"]).toBeNull();
    const afterCutover = await control("log.tail", { after_seq: seqBeforeCutover }, journalToken);
    const changed = entriesOf(afterCutover.data).filter((e) => e["kind"] === "bundle_changed");
    expect(changed).toHaveLength(1);
    expect(typeof changed[0]?.["to_sha"]).toBe("string");
    expect(String(changed[0]?.["to_sha"]).length).toBe(64);
  });

  test("paginated snapshot limit 2 drains all clean rows without dup or omission", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await control("log.snapshot", { limit: 2, ...(cursor !== undefined ? { after_key: cursor } : {}) }, journalToken);
      expect(result.state_modified).toBe(false);
      seen.push(...rowKeys(entriesOf(result.data)));
      if (result.data["has_more"] !== true) {
        expect(result.data["next_cursor"]).toBeNull();
        break;
      }
      const next = result.data["next_cursor"];
      if (typeof next !== "string" || next.length === 0) throw new Error("has_more without next_cursor");
      cursor = next;
      if (page === 9) throw new Error("pagination did not drain");
    }
    expect([...seen].sort()).toEqual(
      ["doc:tenant_a:a1", "doc:tenant_a:a2", "doc:tenant_a:a3", "doc:tenant_a:a4", "note:tenant_a:n1"].sort(),
    );
    expect(new Set(seen).size).toBe(seen.length);
  });

  test("expired cursor, limit cap, history mode, strict payload validation", async () => {
    expect(await codeOf(control("log.tail", { after_seq: 999_999 }, journalToken))).toContain("E_CURSOR_EXPIRED");
    expect(await codeOf(control("log.snapshot", { limit: 201 }, journalToken))).toContain("E_CONTRACT_VIOLATION");
    expect(await codeOf(control("log.tail", { limit: 201 }, journalToken))).toContain("E_CONTRACT_VIOLATION");
    expect(await codeOf(control("log.snapshot", { limit: 0 }, journalToken))).toContain("E_CONTRACT_VIOLATION");
    expect(await codeOf(control("log.tail", { limit: 1.5 }, journalToken))).toContain("E_CONTRACT_VIOLATION");
    expect(await codeOf(control("log.snapshot", { mode: "history" }, journalToken))).toContain("E_PERMISSION_DENIED");
    expect(await codeOf(control("log.tail", { mode: "history" }, journalToken))).toContain("E_PERMISSION_DENIED");
    expect(await codeOf(control("log.snapshot", { mode: "bogus" }, journalToken))).toContain("E_CONTRACT_VIOLATION");
    expect(await codeOf(control("log.snapshot", { max_taint: "bogus" }, journalToken))).toContain("E_CONTRACT_VIOLATION");
    expect(await codeOf(control("log.tail", { after_seq: -1 }, journalToken))).toContain("E_CONTRACT_VIOLATION");
    expect(await codeOf(control("log.snapshot", { bogus_key: 1 }, journalToken))).toContain("E_CONTRACT_VIOLATION");
    expect(await codeOf(control("log.snapshot", { cell_types: [] }, journalToken))).toContain("E_CONTRACT_VIOLATION");
    expect(await codeOf(control("log.snapshot", { cell_types: ["doc", 7] }, journalToken))).toContain("E_CONTRACT_VIOLATION");
    const nullPayload: JcsObject = JSON.parse('{"limit":null}');
    expect(await codeOf(control("log.snapshot", nullPayload, journalToken))).toContain("E_CONTRACT_VIOLATION");
    const filtered = await control("log.snapshot", { cell_types: ["note"] }, journalToken);
    expect(rowKeys(entriesOf(filtered.data))).toEqual(["note:tenant_a:n1"]);
    const stateMode = await control("log.snapshot", { mode: "state" }, journalToken);
    expect(stateMode.state_modified).toBe(false);
  });
});

describe("bundle.schema control verb", () => {
  test("journal permit sees all cells, no ungranted views, meta and field classes verbatim", async () => {
    const result = await control("bundle.schema", {}, journalToken);
    expect(result.state_modified).toBe(false);
    expect(typeof result.data["bundle_sha256"]).toBe("string");
    expect(String(result.data["bundle_sha256"]).length).toBe(64);
    const cells = rec(result.data["cells"]);
    expect(Object.keys(cells).sort()).toContain("doc");
    expect(Object.keys(cells)).toContain("note");
    expect(Object.keys(cells)).toContain("starter");
    const views = rec(result.data["views"]);
    expect(Object.keys(views)).not.toContain("docs");
    expect(Object.keys(views)).not.toContain("pending");
    const doc = rec(cells["doc"]);
    expect(doc["meta"]).toEqual({ fs: "docs", fs_readonly: false });
    expect(doc["retired"]).toBe(false);
    expect(doc["concurrency"]).toEqual({ mode: "partitioned", partition_by: "id" });
    expect(rec(doc["field_classes"])).toEqual({
      id: "key",
      title: "semantic",
      secret_token: "secret",
      owner: "identity",
      profile: "semantic",
      "profile.bio": "noise",
      "profile.stamp": "volatile",
      "profile.deep": "semantic",
      "profile.deep.flag": "semantic",
      tags: "semantic",
    });
    const messages = rec(doc["messages"]);
    const put = rec(messages["put"]);
    expect(put["require_clean"]).toBe(true);
    expect(put["transitions"]).toEqual([
      ["null", "open"],
      ["open", "open"],
    ]);
    expect(rec(put["schema"])["kind"]).toBe("object");
    const remove = rec(messages["remove"]);
    expect(remove["require_right"]).toBe("emit:doc.remove");
    expect(remove["transitions"]).toEqual([["open", "null"]]);
    expect(rec(doc["state_schema"])["kind"]).toBe("object");
  });

  test("emit-only permit sees only its cell; viewer sees granted view but not root_only", async () => {
    const emitSchema = await control("bundle.schema", {}, emitOnlyToken);
    expect(emitSchema.state_modified).toBe(false);
    expect(Object.keys(rec(emitSchema.data["cells"]))).toEqual(["doc"]);
    expect(Object.keys(rec(emitSchema.data["views"]))).toEqual([]);
    const viewerSchema = await control("bundle.schema", {}, viewerToken);
    expect(Object.keys(rec(viewerSchema.data["cells"]))).toEqual([]);
    const views = rec(viewerSchema.data["views"]);
    expect(Object.keys(views)).toEqual(["docs"]);
    const docs = rec(views["docs"]);
    expect(docs["key_col"]).toBe("partition_key");
    expect(arr(docs["columns"]).length).toBeGreaterThan(0);
    const rootSchema = await control("bundle.schema", {}, rootToken);
    expect(Object.keys(rec(rootSchema.data["views"]))).toContain("pending");
    expect(Object.keys(rec(rootSchema.data["views"]))).toContain("docs");
  });

  test("filters intersect and forbidden registry sections never leak", async () => {
    const filtered = await control("bundle.schema", { cell_types: ["note"], views: ["docs"] }, journalToken);
    expect(Object.keys(rec(filtered.data["cells"]))).toEqual(["note"]);
    expect(Object.keys(rec(filtered.data["views"]))).toEqual([]);
    const rootSchema = await control("bundle.schema", {}, rootToken);
    const text = JSON.stringify(rootSchema.data);
    for (const forbidden of [
      "resources",
      "vault_refs",
      "vault://",
      "endpoints",
      "endpoint://",
      "fixtures",
      "fixture-marker-xyz",
      "fixture-title-xyz",
      "fixture-secret-xyz",
      "api_sk",
      "api_base",
    ]) {
      expect(text).not.toContain(forbidden);
    }
    expect(await codeOf(control("bundle.schema", { cell_types: "doc" }, journalToken))).toContain("E_CONTRACT_VIOLATION");
    expect(await codeOf(control("bundle.schema", { bogus: [] }, journalToken))).toContain("E_CONTRACT_VIOLATION");
  });

  test("no active bundle returns null sha and empty cells/views", async () => {
    const freshWs = tempWs();
    const freshCtx = ctxFor(freshWs);
    const init = await runInitVerb(freshCtx, { seed: true }, [], noRpc);
    expect(init.ok).toBe(true);
    const freshRoot = readFileSync(join(freshWs, ".capcli", "private", "keys", "root.key"), "utf8").trim();
    const freshStore = openEngineStore(freshCtx.store_path, { kind: "existing", workspace_dir: freshWs, state_dir: freshCtx.state_dir });
    try {
      const result = await handleDaemonControlVerb({
        verb: "bundle.schema",
        payload: {},
        token: freshRoot,
        activeStore: freshStore,
        ctx: freshCtx,
        stopFn: undefined,
      });
      expect(result.state_modified).toBe(false);
      expect(result.data).toEqual({ bundle_sha256: null, cells: {}, views: {} });
    } finally {
      freshStore.close();
    }
  }, 60_000);
});
