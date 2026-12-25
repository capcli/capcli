import { describe, expect, test } from "bun:test";
import { deriveTurnUuid, hmacSha256HexPure, isJcsArray, isJcsObject, parseJcs, sha256HexPure } from "@capcli/protocol";
import { cell, int, resource, runSerializedTurn, runWorkerEntrypoint, s, scenario } from "../src/worker.wire.js";

const buildUpcastCell = () =>
  cell("worker_probe")
    .doc("worker probe")
    .singleton()
    .state(s.object({ a: s.int().optional(), b: s.int().optional(), x: s.int().optional() }), (cfg) =>
      cfg
        .upcast(1, s.object({ x: s.int().optional() }), (value) => ({ ...value, a: int(1) }))
        .upcast(2, s.object({ x: s.int().optional(), a: s.int().optional() }), (value) => ({ ...value, b: int(2) })),
    )
    .messages({ ping: { schema: s.object({}) } })
    .handlers({ ping: () => [] })
    .fixtures((f) => [f.turn({ name: "ping_ok", golden: true, state: null, message: "ping", payload: {}, expectEffects: [] })])
    .build();

describe("worker bundle entry", () => {
  test("resource throws with worker bundle message", () => {
    expect(() => resource("stripe")).toThrow("resource stripe not available in worker bundle");
  });

  test("scenario throws with worker bundle message", () => {
    expect(() => scenario("escrow_e2e")).toThrow("scenario escrow_e2e not available in worker bundle");
  });

  test("s.int node is the real int primitive", () => {
    expect(s.int().node).toEqual({ kind: "primitive", primitive: "int", meta: {} });
    expect(s.int().optional().node.kind).toBe("optional");
    expect(s.int().nullable().node.kind).toBe("nullable");
  });

  test("built manifest carries the full DSL fields", () => {
    const built = buildUpcastCell();
    expect(built.manifest.id).toBe("worker_probe");
    expect(built.manifest.doc).toBe("worker probe");
    expect(built.manifest.concurrency).toEqual({ mode: "singleton" });
    expect(Object.keys(built.manifest.messages)).toEqual(["ping"]);
    expect(built.fixtures.length).toBe(1);
  });
});

describe("worker turn runner", () => {
  test("duplicate-key input accepted by trusted worker parse and rejected by parseJcs", () => {
    const built = buildUpcastCell();
    const raw = '{"kind":"state","from_ver":3,"to_ver":3,"value":{"a":1,"a":2}}';
    expect(runSerializedTurn(built, "upcast", raw)).toBe('{"value":{"a":2}}');
    expect(() => parseJcs(raw)).toThrow("duplicate JSON key");
  });

  test("state upcast chain applies every step from the source version", () => {
    const built = buildUpcastCell();
    expect(built.manifest.schema_ver).toBe(3);
    expect(runSerializedTurn(built, "upcast", '{"kind":"state","from_ver":1,"to_ver":3,"value":{"x":0}}')).toBe(
      '{"value":{"a":1,"b":2,"x":0}}',
    );
    expect(runSerializedTurn(built, "upcast", '{"kind":"state","from_ver":2,"to_ver":3,"value":{"x":0}}')).toBe('{"value":{"b":2,"x":0}}');
    expect(runSerializedTurn(built, "upcast", '{"kind":"state","from_ver":3,"to_ver":3,"value":{"x":0}}')).toBe('{"value":{"x":0}}');
  });

  test("worker and runner turns produce identical output", () => {
    const built = buildUpcastCell();
    const raw = JSON.stringify({
      state: null,
      message: "ping",
      payload: {},
      prefetched_views: {},
      ctx: { ts: 1, scope_key: "k", taint: "clean", corr_id: "c", epoch: 1, partition_key: "", permit_id: "p", signal_id: "s" },
    });
    expect(runSerializedTurn(built, "turn", raw)).toBe('{"effects":[],"logs":[]}');
  });
});

describe("worker IO injection and HMAC turn uuid", () => {
  test("runWorkerEntrypoint uses only injected IO", async () => {
    const built = buildUpcastCell();
    const lines: string[] = [];
    const code = await runWorkerEntrypoint(built, {
      readStdin: async () =>
        JSON.stringify({
          state: null,
          message: "ping",
          payload: {},
          prefetched_views: {},
          ctx: { ts: 1, scope_key: "k", taint: "clean", corr_id: "c", epoch: 1, partition_key: "", permit_id: "p", signal_id: "s" },
        }),
      readMode: () => "turn",
      writeLine: async (line) => void lines.push(line),
    });
    expect(code).toBe(0);
    expect(lines).toEqual(['{"effects":[],"logs":[]}']);
  });

  test("ctx.uuid is HMAC-SHA256 keyed by permit, not a plain hash", () => {
    // RFC 2104 / well-known HMAC-SHA256 vector for the pure implementation.
    expect(hmacSha256HexPure("key", "The quick brown fox jumps over the lazy dog")).toBe(
      "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8",
    );
    const built = cell("uuid_probe")
      .doc("uuid probe")
      .singleton()
      .state(s.object({ status: s.string() }))
      .messages({ ping: { schema: s.object({}) } })
      .handlers({ ping: ({ ctx }) => [ctx.fail(ctx.uuid())] })
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: {}, expectEffects: [] })])
      .build();
    const raw = JSON.stringify({
      state: null,
      message: "ping",
      payload: {},
      prefetched_views: {},
      ctx: { ts: 1, scope_key: "k", taint: "clean", corr_id: "c", epoch: 1, partition_key: "", permit_id: "permit_1", signal_id: "sig_1" },
    });
    const out = parseJcs(runSerializedTurn(built, "turn", raw));
    if (!isJcsObject(out) || !isJcsArray(out["effects"])) throw new Error("turn output must carry an effects array");
    const first = out["effects"][0];
    const terminalReason = isJcsObject(first) ? first["terminal_reason"] : undefined;
    expect(terminalReason).toBe(deriveTurnUuid("permit_1", "sig_1", 0, hmacSha256HexPure));
    // The 1-arg plain hash is silently assignable to HmacFn; prove we did not pass it.
    expect(terminalReason).not.toBe(deriveTurnUuid("permit_1", "sig_1", 0, (_key, message) => sha256HexPure(message)));
  });
});
