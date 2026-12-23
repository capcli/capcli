import { describe, expect, test } from "bun:test";
import { runSerializedTurn as runRunnerTurn } from "../src/runner.wire.js";
import { cell, int, resource, runSerializedTurn, s, scenario } from "../src/worker.wire.js";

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
  test("duplicate-key input accepted by worker parse and rejected by runner parse", () => {
    const built = buildUpcastCell();
    const raw = '{"kind":"state","from_ver":3,"to_ver":3,"value":{"a":1,"a":2}}';
    expect(runSerializedTurn(built, "upcast", raw)).toBe('{"value":{"a":2}}');
    expect(() => runRunnerTurn(built, "upcast", raw)).toThrow("duplicate JSON key");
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
    expect(runRunnerTurn(built, "turn", raw)).toBe('{"effects":[],"logs":[]}');
  });
});
