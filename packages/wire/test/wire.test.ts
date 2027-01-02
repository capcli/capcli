import { describe, expect, test } from "bun:test";
import { type JcsValue, decodeIpcFrame, decodeIpcRequestFrame, encodeIpcFrame } from "@capcli/protocol";
import type { WireTransport } from "@capcli/protocol";
import {
  WireRpcError,
  countQuarantineEntries,
  createIpcServerRouter,
  createWireClient,
  createWireServer,
  encodeCursor,
  encodeQuarantineEntry,
  parseCursor,
  parseQuarantine,
} from "../src/index.js";

interface MemoryState {
  cursor: string | null;
  quarantine: string;
  requests: { method: string; params: unknown; token?: string }[];
}

const memoryTransport = (
  state: MemoryState,
  kernel: (method: string, params: Record<string, unknown>) => JcsValue,
  token?: string,
): WireTransport => ({
  request: async (frame) => {
    const decoded = decodeIpcFrame(frame);
    if (decoded === null) throw new Error("partial frame");
    const req = decodeIpcRequestFrame(decoded.value);
    state.requests.push({ method: req.method, params: req.params, ...(req.token !== undefined ? { token: req.token } : {}) });
    try {
      const result = kernel(req.method, { ...req.params });
      return encodeIpcFrame({ id: req.id, ok: true, result });
    } catch (err) {
      const code = err instanceof WireRpcError ? err.payload.code : "E_IO_UPSTREAM";
      return encodeIpcFrame({
        id: req.id,
        ok: false,
        error: { code, message: err instanceof Error ? err.message : String(err), retryable: false },
      });
    }
  },
  serve: async () => ({ stop: async () => undefined }),
  load_cursor: async () => state.cursor,
  save_cursor_atomic: async (text) => {
    state.cursor = text;
  },
  append_quarantine: async (line) => {
    state.quarantine += line;
  },
  count_quarantine: async () => countQuarantineEntries(state.quarantine),
  sleep: async () => undefined,
  ...(token !== undefined ? { token } : {}),
});

describe("cursor + quarantine codecs", () => {
  test("cursor round-trip and strict decode", () => {
    expect(parseCursor(null)).toBeNull();
    expect(parseCursor("")).toBeNull();
    const text = encodeCursor({ after_seq: 42, bundle_sha: "abc" });
    expect(parseCursor(text)).toEqual({ after_seq: 42, bundle_sha: "abc" });
    expect(() => parseCursor('{"after_seq":-1,"bundle_sha":"x"}')).toThrow("non-negative");
    expect(() => parseCursor('{"after_seq":1,"bundle_sha":"x","extra":1}')).toThrow("unknown cursor key");
    expect(() => encodeCursor({ after_seq: 1.5, bundle_sha: "x" })).toThrow("non-negative integer");
  });
  test("quarantine NDJSON round-trip and count", () => {
    const text =
      encodeQuarantineEntry({ commit_seq: 7, reason: "bad_row", cell_type: "item", partition_key: "n1", scope_key: "*" }) +
      encodeQuarantineEntry({ commit_seq: 8, reason: "bad_title" });
    expect(countQuarantineEntries(text)).toBe(2);
    expect(countQuarantineEntries("")).toBe(0);
    expect(parseQuarantine(text)).toEqual([
      { commit_seq: 7, reason: "bad_row", cell_type: "item", partition_key: "n1", scope_key: "*" },
      { commit_seq: 8, reason: "bad_title" },
    ]);
    expect(() => parseQuarantine('{"commit_seq":1}\n')).toThrow("reason");
    expect(() => encodeQuarantineEntry({ commit_seq: 1, reason: "" })).toThrow("non-empty");
  });
});

describe("wire client", () => {
  test("log snapshot/tail, register, cursor + quarantine persistence via transport", async () => {
    const state: MemoryState = { cursor: null, quarantine: "", requests: [] };
    const client = createWireClient(
      memoryTransport(
        state,
        (method) => {
          if (method === "log.snapshot") return { entries: [], snapshot_commit_seq: 5, bundle_sha: "sha1" };
          if (method === "log.tail") return { entries: [], high_water_commit_seq: 9 };
          if (method === "server.register") return { registered: true, commit_seq: 9 };
          if (method === "vault.scan") return { leaked: false };
          throw new Error(`unexpected ${method}`);
        },
        "chan-token",
      ),
    );
    const snap = await client.log_snapshot({ cell_types: ["item"], mode: "state" });
    expect(snap.snapshot_commit_seq).toBe(5);
    const page = await client.log_tail({ after_seq: 5, limit: 128, outcomes: ["committed"], meta_tags: { role: "node" }, mode: "state" });
    expect(page.high_water_commit_seq).toBe(9);
    expect((await client.server_register({ id: "graph", kind: "view", views: ["impact"] })).registered).toBe(true);
    expect((await client.vault_scan({ text: "hello" })).leaked).toBe(false);
    expect(state.requests.map((r) => r.method)).toEqual(["log.snapshot", "log.tail", "server.register", "vault.scan"]);
    expect(state.requests.every((r) => r.token === "chan-token")).toBe(true);
    expect(await client.load_cursor()).toBeNull();
    await client.save_cursor_atomic({ after_seq: 9, bundle_sha: "sha1" });
    expect(await client.load_cursor()).toEqual({ after_seq: 9, bundle_sha: "sha1" });
    await client.append_quarantine({ commit_seq: 9, reason: "bad_row" });
    expect(await client.count_quarantine()).toBe(1);
  });

  test("error frames surface as WireRpcError with preserved code", async () => {
    const state: MemoryState = { cursor: null, quarantine: "", requests: [] };
    const client = createWireClient(
      memoryTransport(state, () => {
        throw new WireRpcError({ code: "E_CURSOR_EXPIRED", message: "cursor expired", retryable: false });
      }),
    );
    const err: unknown = await client.log_tail({ after_seq: 1, limit: 1, mode: "state" }).catch((e: unknown) => e);
    expect(err instanceof WireRpcError).toBe(true);
    if (err instanceof WireRpcError) {
      expect(err.payload.code).toBe("E_CURSOR_EXPIRED");
      expect(err.payload.retryable).toBe(false);
    }
  });
});

describe("wire server", () => {
  test("health/repair/query dispatch, token check, error frames", async () => {
    const handlers = {
      health: async () => ({
        status: "degraded" as const,
        ok: true,
        high_water_commit_seq: 9,
        lag_commit_seq: 0,
        quarantined_count: 1,
        degraded: true as const,
        rebuilding: false as const,
      }),
      repair: async () => ({ rebuilt: true, high_water_commit_seq: 9, quarantined_count: 1 }),
      "query.route": async () => ({
        items: [{ id: "n2", depth: 1, title: "Downstream" }],
        pagination: { has_more: false, next_cursor: null },
        read_epoch: 9,
        taint: "untrusted" as const,
      }),
    };
    const queryFrame = encodeIpcFrame({
      id: "q1",
      method: "query.route",
      token: "tok",
      params: { provider: "graph", view: "impact", scope_key: "*", params: { root: "n1" }, min_commit_seq: 9 },
    });
    const ok = decodeIpcFrame(await createIpcServerRouter(handlers, { token: "tok" }).handle_frame(queryFrame));
    expect(ok?.value).toMatchObject({ id: "q1", ok: true });
    const denied = decodeIpcFrame(await createIpcServerRouter(handlers, { token: "wrong" }).handle_frame(queryFrame));
    expect(denied?.value).toMatchObject({ id: "q1", ok: false, error: { code: "E_PERMISSION_DENIED" } });
    const router = createIpcServerRouter(handlers);
    const health = decodeIpcFrame(await router.handle_frame(encodeIpcFrame({ id: "h1", method: "health", params: {} })));
    expect(health?.value).toMatchObject({ ok: true, result: { ok: true, high_water_commit_seq: 9 } });
    const unsupported = decodeIpcFrame(
      await router.handle_frame(encodeIpcFrame({ id: "x1", method: "log.tail", params: { after_seq: 0, limit: 1, mode: "state" } })),
    );
    expect(unsupported?.value).toMatchObject({ ok: false, error: { code: "E_CONTRACT_VIOLATION" } });
    expect(router.methods).toEqual(["query.route", "health", "repair"]);
  });

  test("createWireServer delegates to transport.serve", async () => {
    const state: MemoryState = { cursor: null, quarantine: "", requests: [] };
    const transport = memoryTransport(state, () => ({}));
    let served: ((frame: Uint8Array) => Promise<Uint8Array>) | undefined;
    const handle = await createWireServer(
      {
        ...transport,
        serve: async (h) => {
          served = h;
          return { stop: async () => undefined };
        },
      },
      {
        health: async () => ({
          status: "up" as const,
          ok: true as const,
          high_water_commit_seq: 0,
          lag_commit_seq: 0,
          quarantined_count: 0,
          degraded: false as const,
          rebuilding: false as const,
        }),
      },
    );
    expect(typeof served).toBe("function");
    const res = served === undefined ? undefined : decodeIpcFrame(await served(encodeIpcFrame({ id: "h", method: "health", params: {} })));
    expect(res?.value).toMatchObject({ ok: true });
    await handle.stop();
  });
});

describe("wire client method surface", () => {
  test("every RPC method frames through the transport", async () => {
    const state: MemoryState = { cursor: null, quarantine: "", requests: [] };
    const results: Record<string, JcsValue> = {
      "outbox.claim": { leases: [] },
      "outbox.complete": { settled: true },
      "outbox.authorize": { authorized: true },
      "query.route": { items: [], pagination: { has_more: false, next_cursor: null }, read_epoch: 1, taint: "clean" },
      health: {
        status: "up",
        ok: true,
        high_water_commit_seq: 1,
        lag_commit_seq: 0,
        quarantined_count: 0,
        degraded: false,
        rebuilding: false,
      },
      repair: { rebuilt: true, high_water_commit_seq: 1, quarantined_count: 0 },
      "vault.secret_set": { vault_ref: "vault://stripe/key", set: true, vault_backend: "aes256gcm", source: "vault_file" },
      "vault.reload": { reloaded_count: 1, vault_backend: "aes256gcm", env_sourced_refs: [] },
      "vault.check": { ok: true, checked_count: 1 },
    };
    const client = createWireClient(memoryTransport(state, (method) => results[method] ?? {}));
    await client.outbox_claim({ resource_ids: ["stripe"], limit: 1 });
    await client.outbox_complete({ io_id: "io1", attempts: 1, leased_until: 5000, status: "done", http_status: 200 });
    await client.outbox_authorize({ io_id: "io1" });
    await client.query_route({ provider: "graph", view: "impact", scope_key: "*", params: { root: "n1" }, min_commit_seq: 3 });
    await client.health();
    await client.health({ server_id: "graph" });
    await client.repair({ provider: "graph" });
    await client.vault_secret_set({ vault_ref: "vault://stripe/key", secret: "s3cr3t" });
    await client.vault_reload({ vault_refs: ["vault://stripe/key"] });
    await client.vault_check({ vault_refs: ["vault://stripe/key"] });
    await client.sleep(1);
    expect(state.requests.map((r) => r.method)).toEqual([
      "outbox.claim",
      "outbox.complete",
      "outbox.authorize",
      "query.route",
      "health",
      "health",
      "repair",
      "vault.secret_set",
      "vault.reload",
      "vault.check",
    ]);
  });

  test("repair dispatch and handler error codes survive framing", async () => {
    const router = createIpcServerRouter({
      repair: async (req) => ({ rebuilt: req.drop_poison === true, high_water_commit_seq: 1, quarantined_count: 0 }),
      health: async () => {
        throw new WireRpcError({ code: "E_IO_UPSTREAM", message: "down", retryable: true });
      },
      "query.route": async () => ({
        items: [],
        pagination: { has_more: false, next_cursor: null },
        read_epoch: 1,
        taint: "clean" as const,
      }),
    });
    const repair = decodeIpcFrame(
      await router.handle_frame(encodeIpcFrame({ id: "r", method: "repair", params: { provider: "graph", drop_poison: true } })),
    );
    expect(repair?.value).toMatchObject({ ok: true, result: { rebuilt: true } });
    const boom = decodeIpcFrame(await router.handle_frame(encodeIpcFrame({ id: "h", method: "health", params: {} })));
    expect(boom?.value).toMatchObject({ ok: false, error: { code: "E_IO_UPSTREAM", retryable: true } });
    const badTaint = decodeIpcFrame(
      await router.handle_frame(
        encodeIpcFrame({
          id: "q",
          method: "query.route",
          params: { provider: "graph", view: "impact", scope_key: "*", params: {}, max_taint: "bogus" },
        }),
      ),
    );
    expect(badTaint?.value).toMatchObject({ ok: false, error: { code: "E_CONTRACT_VIOLATION" } });
  });
});
