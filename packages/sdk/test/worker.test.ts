import { describe, expect, test } from "bun:test";
import { fail } from "../src/fail.core.js";
import { runSerializedTurn as runRunnerTurn } from "../src/runner.wire.js";
import { cell, resource, runSerializedTurn, s, scenario } from "../src/worker.wire.js";

const intSchema = () => {
  const make = s["int"];
  return make === undefined ? fail("worker s.int missing") : make();
};

interface StateCfg {
  readonly upcast: (fromVer: number, schema: ReturnType<typeof intSchema>, fn: (value: Record<string, number>) => object) => StateCfg;
}

const buildUpcastCell = () =>
  cell("worker_probe")
    .state(intSchema(), (cfg: StateCfg) =>
      cfg.upcast(1, intSchema(), (value) => ({ ...value, a: 1 })).upcast(2, intSchema(), (value) => ({ ...value, b: 2 })),
    )
    .handlers({ ping: () => [] })
    .build();

describe("worker bundle stubs", () => {
  test("resource throws with worker bundle message", () => {
    expect(() => resource("stripe")).toThrow("resource stripe not available in worker bundle");
  });

  test("scenario throws with worker bundle message", () => {
    expect(() => scenario("escrow_e2e")).toThrow("scenario escrow_e2e not available in worker bundle");
  });

  test("s.int node is the string primitive stub", () => {
    expect(intSchema().node).toEqual({ kind: "primitive", primitive: "string", meta: {} });
    expect(intSchema().optional().nullable().node).toEqual({ kind: "primitive", primitive: "string", meta: {} });
  });

  test("built manifest carries empty stripped fields", () => {
    const built = cell("worker_probe")
      .handlers({ ping: () => [] })
      .build();
    expect(built.manifest).toEqual({
      id: "worker_probe",
      doc: "",
      schema_ver: 1,
      concurrency: { mode: "stateless" },
      retired: false,
      indexes: [],
      state_schema: null,
      required_rights: [],
      limits: {},
      messages: {},
      subscribes: {},
    });
    expect(built.fixtures).toEqual([]);
  });
});

describe("worker turn runner", () => {
  test("duplicate-key input accepted by worker parse and rejected by runner parse", () => {
    const built = cell("worker_probe")
      .handlers({ ping: () => [] })
      .build();
    const raw = '{"kind":"state","from_ver":1,"to_ver":1,"value":{"a":1,"a":2}}';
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
