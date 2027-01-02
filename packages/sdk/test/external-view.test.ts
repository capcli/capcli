import { describe, expect, test } from "bun:test";
import { validateSchemaNode } from "@capcli/protocol";
import { bind, cell, externalView, int, s } from "../src/index.js";
import { externalView as workerExternalView } from "../src/worker.wire.js";

describe("s.opaque and .meta", () => {
  test("opaque node validates JCS objects only", () => {
    const def = s.opaque();
    expect(def.node).toEqual({ kind: "opaque", meta: {} });
    expect(validateSchemaNode(def.node, { priority: 1 })).toEqual([]);
    expect(validateSchemaNode(def.node, [1])).toEqual(["$: expected opaque JCS object"]);
    expect(validateSchemaNode(def.node, "x")).toEqual(["$: expected opaque JCS object"]);
    const state = s.object({ id: s.string(), props: s.opaque() });
    expect(validateSchemaNode(state.node, { id: "n1", props: { a: [true] } })).toEqual([]);
    expect(validateSchemaNode(state.node, { id: "n1", props: 3 })).toEqual(["$.props: expected opaque JCS object"]);
  });

  test("schema .meta accumulates tags, last write wins, rejects bad entries", () => {
    const def = s.string().meta("role", "node").meta("weight", 2).meta("role", "edge").meta("flag", true);
    expect(def.node.meta.tags).toEqual({ role: "edge", weight: 2, flag: true });
    expect(s.opaque().meta("role", "props").node.meta.tags).toEqual({ role: "props" });
    expect(() => s.string().meta("", "x")).toThrow("must be non-empty");
    expect(() => s.string().meta("__proto__", "x")).toThrow("forbidden");
    expect(() => s.string().meta("k", Number.NaN)).toThrow("must be a string, finite number, or boolean");
  });

  test("cell .meta lands in CellManifest.meta", () => {
    const built = cell("item")
      .doc("node")
      .summary("node")
      .meta("role", "node")
      .meta("tier", 1)
      .partitioned("id")
      .state(s.object({ id: s.string(), props: s.opaque() }))
      .rights(["view:probe_view"])
      .messages({ upsert: { schema: s.object({ id: s.string(), props: s.opaque() }), require_clean: true } })
      .handlers({ upsert: ({ payload, ctx }) => [ctx.mutate({ ...payload })] })
      .fixtures((f) => [
        f.turn({
          name: "up",
          golden: true,
          state: null,
          message: "upsert",
          payload: { id: "n1", props: {} },
          expect_effects: [{ kind: "Mutate" }],
        }),
      ])
      .build();
    expect(built.manifest.meta).toEqual({ role: "node", tier: 1 });
    expect(built.manifest.required_rights).toEqual(["view:probe_view"]);
  });

  test("prefetch rejects external provider.view ids at runtime", () => {
    expect(() =>
      cell("probe2")
        .doc("probe")
        .partitioned("id")
        .state(s.object({ id: s.string() }))
        .messages({
          ping: {
            schema: s.object({ id: s.string() }),
            // @ts-expect-error external views are banned from prefetch
            prefetch: { impact: ["graph.impact", { root: bind.payload("id") }] },
          },
        })
        .handlers({ ping: () => [] })
        .fixtures((f) => [f.turn({ name: "p", golden: true, state: null, message: "ping", payload: { id: "n1" }, expect_effects: [] })])
        .build(),
    ).toThrow("invalid");
  });
});

describe("externalView builder", () => {
  test("builds snake_case ExternalViewSpec with aggregate default", () => {
    const spec = externalView("graph", "impact")
      .doc("impact traversal")
      .params(s.object({ root: s.string(), max_depth: s.int().optional() }))
      .row(s.object({ id: s.string(), depth: s.int(), title: s.string() }))
      .sim_mock([{ id: "n2", depth: int(1), title: "Downstream" }])
      .build();
    expect(spec.provider).toBe("graph");
    expect(spec.view).toBe("impact");
    expect(spec.taint_policy).toBe("aggregate");
    expect(spec.sim_mock).toEqual([{ id: "n2", depth: 1, title: "Downstream" }]);
    expect(spec.params.kind).toBe("object");
    expect(spec.row.kind).toBe("object");
  });

  test("clean_only policy and validation failures", () => {
    const spec = externalView("graph", "clean_impact")
      .doc("clean impact")
      .taint_policy("clean_only")
      .params(s.object({ root: s.string() }))
      .row(s.object({ id: s.string() }))
      .sim_mock([])
      .build();
    expect(spec.taint_policy).toBe("clean_only");
    expect(() => externalView("bad provider", "impact")).toThrow("invalid");
    expect(() =>
      externalView("graph", "impact")
        .doc("x")
        .params(s.object({ root: s.string() }))
        .row(s.object({ id: s.string() }))
        .sim_mock([{ id: 3 }])
        .build(),
    ).toThrow("does not match row schema");
    expect(() => externalView("graph", "impact").doc("x").params(s.string())).toThrow("object schema");
  });

  test("worker bundle externalView fails typed", () => {
    expect(() => workerExternalView("graph", "impact")).toThrow("externalView graph.impact not available in worker bundle");
  });
});
