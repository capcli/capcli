import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBusToken, writeBusToken } from "@capcli/engine";
import {
  type CapsResult,
  DEFAULT_SYSTEM_LIMITS,
  type ExternalViewSpec,
  type RegistryJson,
  TOKEN_CAGE,
  extractErrCode,
  parseExternalViewTargetCore,
} from "@capcli/protocol";
import { createIpcSocketTransport } from "@capcli/runtime";
import { WireRpcError, createIpcFrameCodec, createWireClient, createWireServer } from "@capcli/wire";
import { SKILL_MD_CARD, checkSkillDriftCore, renderSkillMd } from "../src/assets.wire.js";
import { assertGrantableRightsCore } from "../src/permit.wire.js";
import { projectServersCore, toCapsSyncEntitiesCore } from "../src/projection.core.js";
import { externalViewEntryCore, resolveExternalViewSpecCore } from "../src/sync.core.js";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const tempRoot = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-kernel-"));
  roots.push(dir);
  return dir;
};

const externalSpec = (): ExternalViewSpec => ({
  provider: "graph",
  view: "impact",
  doc: "impact",
  taint_policy: "aggregate",
  sim_mock: [],
  params: {
    kind: "object",
    properties: { root: { kind: "primitive", primitive: "string", meta: {} } },
    required: ["root"],
    additional_properties: false,
    meta: {},
  },
  row: {
    kind: "object",
    properties: {
      id: { kind: "primitive", primitive: "string", meta: {} },
      depth: { kind: "primitive", primitive: "int", meta: {} },
    },
    required: ["id", "depth"],
    additional_properties: false,
    meta: {},
  },
});

const registryWith = (external: boolean): RegistryJson => ({
  bundle_sha256: "0".repeat(64),
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: { max_upload_bytes: 1024, allowed_mime: [], strict_blob_isolation: true },
  cells: {},
  views: {},
  resources: {
    stripe: {
      id: "stripe",
      http: {
        base_url_ref: "endpoint://stripe_api",
        auth: { type: "bearer", vault_ref: "vault://stripe_sk" },
        rate_limit: { calls_per_min: 60, calls_per_month: 1000 },
      },
      operations: {},
      vault_refs: ["vault://stripe_sk"],
    },
  },
  ...(external ? { external_views: { "graph.impact": externalSpec() } } : {}),
});

describe("skill card", () => {
  test("constant card fits the token cage and carries the GUIDE pointer, zero table dumps", () => {
    const bytes = new TextEncoder().encode(SKILL_MD_CARD).byteLength;
    expect(bytes).toBeLessThanOrEqual(2000);
    expect(Math.ceil(bytes / 4)).toBeLessThanOrEqual(TOKEN_CAGE.SKILL_MD_TOKENS);
    expect(SKILL_MD_CARD).toContain(".capcli/worktree/sdk/GUIDE.md");
    expect(SKILL_MD_CARD).not.toContain("| cell |");
    expect(renderSkillMd()).toBe(SKILL_MD_CARD);
    expect(checkSkillDriftCore(SKILL_MD_CARD, SKILL_MD_CARD)).toEqual([]);
    expect(checkSkillDriftCore("stale", SKILL_MD_CARD).length).toBeGreaterThan(0);
  });
});

describe("kernel rights", () => {
  test("view:journal, view:provider.view, outbox:claim are grantable; bundle:swap is not", () => {
    const withExternal = registryWith(true);
    const authorize = (): boolean => true;
    expect(() =>
      assertGrantableRightsCore(withExternal, ["*"], ["view:journal", "view:graph.impact", "outbox:claim:stripe"], authorize),
    ).not.toThrow();
    expect(() => assertGrantableRightsCore(withExternal, ["*"], ["view:nope.nope"], authorize)).toThrow();
    expect(() => assertGrantableRightsCore(withExternal, ["*"], ["bundle:swap"], authorize)).toThrow();
  });
});

describe("caps server projection", () => {
  test("per-server status, lag, quarantine, degraded project into caps entities", () => {
    const servers = projectServersCore(
      [
        {
          id: "io",
          status: "up",
          ok: true,
          high_water_commit_seq: 8,
          lag_commit_seq: 2,
          quarantined_count: 0,
          degraded: false,
          rebuilding: false,
        },
        {
          id: "graph",
          status: "degraded",
          ok: true,
          high_water_commit_seq: 5,
          lag_commit_seq: 5,
          quarantined_count: 2,
          degraded: true,
          rebuilding: false,
        },
        { id: "sql_view", status: "down", ok: false, high_water_commit_seq: 0 },
      ],
      10,
    );
    expect(servers.find((s) => s.id === "io")).toMatchObject({ status: "up", lag_commit_seq: 2, degraded: false });
    expect(servers.find((s) => s.id === "graph")).toMatchObject({ status: "degraded", lag_commit_seq: 5, quarantined_count: 2 });
    expect(servers.find((s) => s.id === "sql_view")?.status).toBe("down");
    const caps: CapsResult = {
      attention_only: false,
      cells: [],
      cells_total: 0,
      has_more: false,
      views: [],
      resources: [],
      pending_applies: [],
      servers,
    };
    const entities = toCapsSyncEntitiesCore(caps);
    expect(JSON.stringify(entities)).toContain("server:graph");
  });
});

describe("external view target + entry synthesis", () => {
  test("provider.view parses; spec resolves; entry carries row columns", () => {
    expect(parseExternalViewTargetCore("graph.impact")).toEqual({ provider: "graph", view: "impact" });
    expect(parseExternalViewTargetCore("item_list")).toBeUndefined();
    const registry = registryWith(true);
    const resolved = resolveExternalViewSpecCore(registry, "graph.impact");
    const entry = externalViewEntryCore(resolved);
    expect(entry.key_col).toBe("id");
    expect(entry.columns.map((c) => c.name)).toContain("depth");
    expect(() => resolveExternalViewSpecCore(registry, "graph.nope")).toThrow();
  });
});

describe("bus transport roundtrip", () => {
  test("wire server health/query/repair over the surface socket transport; token enforced", async () => {
    const root = tempRoot();
    const socketPath = join(root, "chan.sock");
    const transport = createIpcSocketTransport({
      codec: createIpcFrameCodec(),
      kernelSocketPath: socketPath,
      chanSocketPath: socketPath,
      dataDir: root,
      token: "chan-token",
    });
    const server = await createWireServer(transport, {
      health: async () => ({
        status: "degraded",
        ok: true,
        high_water_commit_seq: 7,
        lag_commit_seq: 0,
        quarantined_count: 1,
        degraded: true,
        rebuilding: false,
      }),
      repair: async () => ({ rebuilt: true, high_water_commit_seq: 7, quarantined_count: 1 }),
      "query.route": async () => ({
        items: [{ id: "n2", depth: 1 }],
        pagination: { has_more: false, next_cursor: null },
        read_epoch: 7,
        taint: "clean",
      }),
    });
    try {
      const client = createWireClient(
        createIpcSocketTransport({ codec: createIpcFrameCodec(), kernelSocketPath: socketPath, dataDir: root, token: "chan-token" }),
      );
      expect((await client.health({ server_id: "graph" })).high_water_commit_seq).toBe(7);
      const routed = await client.queryRoute({ provider: "graph", view: "impact", scope_key: "tenant", params: { root: "n1" } });
      expect(routed.items).toEqual([{ id: "n2", depth: 1 }]);
      expect((await client.repair({ provider: "graph" })).rebuilt).toBe(true);
      const wrong = createWireClient(
        createIpcSocketTransport({ codec: createIpcFrameCodec(), kernelSocketPath: socketPath, dataDir: root, token: "wrong" }),
      );
      let code: string | undefined;
      try {
        await wrong.health({});
      } catch (err) {
        code = err instanceof WireRpcError ? err.payload.code : extractErrCode(err);
      }
      expect(code).toBe("E_PERMISSION_DENIED");
      await client.saveCursorAtomic({ after_seq: 7, bundle_sha: "abc" });
      expect(await client.loadCursor()).toMatchObject({ after_seq: 7 });
      await client.appendQuarantine({ commit_seq: 3, reason: "poison", cell_type: "item" });
      expect(await client.countQuarantine()).toBe(1);
    } finally {
      await server.stop();
    }
  });

  test("bus token file roundtrips owner-only", () => {
    const root = tempRoot();
    writeBusToken(root, "bus-token-value");
    expect(readBusToken(root)).toBe("bus-token-value");
  });
});
