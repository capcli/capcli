import { describe, expect, test } from "bun:test";
import { flattenEffects } from "../src/builder.core.js";
import {
  normalizeFixture,
  normalizeIndex,
  normalizeLimits,
  normalizeMessages,
  normalizePrefetch,
  normalizeSubscribes,
} from "../src/cell-builder.core.js";
import { executeWorkerUpcastCore, makeUpcastFrom, runUpcastChain } from "../src/cell-runtime.core.js";
import { bind, cell, int, resource, runSerializedTurn, s, scenario } from "../src/index.js";
import { normalizePrefetchParams } from "../src/schema.core.js";

declare module "../src/builder.types.js" {
  interface IoOperations {
    readonly stripe: {
      readonly capture: {
        readonly req: { readonly amount: number };
        readonly res: { readonly ok: boolean };
      };
    };
  }
}

type Loose = Record<string, (...args: unknown[]) => unknown>;
const loose = (value: unknown): Loose => {
  if (typeof value !== "object" || value === null) throw new Error("loose() requires an object");
  const out: Loose = {};
  for (const [key, member] of Object.entries(value)) {
    if (typeof member === "function") out[key] = (...args: unknown[]): unknown => Reflect.apply(member, value, args);
  }
  return out;
};
const call = (fn: unknown, ...args: unknown[]): unknown => {
  if (typeof fn !== "function") throw new Error("call() requires a function");
  return Reflect.apply(fn, undefined, args);
};
const invalidHandlerReturn = (value: unknown): readonly never[] => {
  const box: Record<string, readonly never[]> = {};
  Reflect.set(box, "value", value);
  return box["value"] ?? [];
};

const turnRaw = (message: string, prefetched: Record<string, unknown> = {}, partition_key = "tenant1") =>
  JSON.stringify({
    state: { status: "open", tenant: "tenant1" },
    message,
    payload: { tenant: "tenant1" },
    prefetched_views: prefetched,
    ctx: {
      ts: 1000,
      scope_key: "tenant1",
      taint: "clean",
      corr_id: "corr1",
      epoch: 1,
      partition_key: partition_key,
      permit_id: "permit1",
      signal_id: "sig1",
    },
  });

describe("builder index/summary/stateless/prefetch order", () => {
  test("state index single and compound", () => {
    const built = cell("indexed_cell")
      .doc("indexed")
      .singleton()
      .state(s.object({ status: s.string(), tenant: s.string() }), (cfg) => cfg.index("status").index(["tenant", "status"]))
      .messages({ ping: { schema: s.object({}) } })
      .handlers({ ping: () => [] })
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: {}, expect_effects: [] })])
      .build();
    expect(built.manifest.indexes).toEqual(["status", ["tenant", "status"]]);
  });
  test("summary ceiling and prefetch before state", () => {
    expect(() => cell("sum_cell").summary("x".repeat(61))).toThrow("summary exceeds 60");
    expect(typeof cell("sum_cell").summary("short summary").doc).toBe("function");
    expect(() => loose(cell("pre_cell"))["prefetch"]?.({})).toThrow("call .state() before .prefetch()");
  });
  test("stateless cell builds and cannot mutate/delete", () => {
    const built = cell("stateless_cell")
      .doc("stateless")
      .stateless()
      .messages({ ping: { schema: s.object({}) }, wipe: { schema: s.object({}) } })
      .handlers({
        ping: ({ ctx }) => {
          loose(ctx)["mutate"]?.({});
          return [];
        },
        wipe: ({ ctx }) => {
          loose(ctx)["delete"]?.();
          return [];
        },
      })
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: {}, expect_effects: [] })])
      .build();
    expect(built.manifest.concurrency).toEqual({ mode: "stateless" });
    expect(() => runSerializedTurn(built, "turn", turnRaw("ping"))).toThrow("stateless cell cannot mutate");
    expect(() => runSerializedTurn(built, "turn", turnRaw("wipe"))).toThrow("stateless cell cannot delete");
  });
});

describe("normalize helpers error paths", () => {
  test("normalizeLimits", () => {
    expect(normalizeLimits({})).toEqual({});
    expect(normalizeLimits({ turn_budget_ceiling: 50 })).toEqual({ turn_budget_ceiling: 50 });
    expect(() => normalizeLimits("nope")).toThrow("limits must be a plain object");
    expect(() => normalizeLimits({ turn_budget_ceiling: "50" })).toThrow("turn_budget_ceiling must be an integer");
    expect(() => normalizeLimits({ turn_budget: 50 })).toThrow("unknown limits key");
  });
  test("normalizeIndex", () => {
    expect(normalizeIndex("status")).toBe("status");
    expect(normalizeIndex(["a", "b"])).toEqual(["a", "b"]);
    expect(() => normalizeIndex([])).toThrow("compound index must be non-empty");
    expect(() => normalizeIndex("")).toThrow();
  });
  test("transitions, require_right, prefetch binding, subscribe spec via normalizeMessages/Subscribes", () => {
    const ok = normalizeMessages("c1", {
      go: { schema: s.object({}), transitions: [["open", "done"]], require_right: "approve:ops" },
    });
    expect(ok.messages["go"]?.transitions).toEqual([["open", "done"]]);
    expect(ok.messages["go"]?.require_right).toBe("approve:ops");
    expect(() => normalizeMessages("c1", { go: { schema: s.object({}), transitions: "nope" } })).toThrow("transitions must be array");
    expect(() => normalizeMessages("c1", { go: { schema: s.object({}), transitions: [["only"]] } })).toThrow("[from, to] pair");
    expect(() => normalizeMessages("c1", { go: { schema: s.object({}), transitions: [[1, "done"]] } })).toThrow("[from, to] pair");
    expect(() => normalizeMessages("c1", { go: { schema: s.object({}), require_right: "bogus" } })).toThrow("invalid require_right");
    expect(() => normalizePrefetch({ slot: "notpair" }, "c1")).toThrow("invalid prefetch binding");
    expect(() => normalizePrefetch({ slot: [5, {}] }, "c1")).toThrow("invalid prefetch binding");
    expect(normalizePrefetch({ slot: ["view1", { tenant: bind.payload("tenant") }] }, "c1")["slot"]?.view_id).toBe("view1");
    expect(() => normalizeSubscribes({ "topic.news": { schema: s.object({}) } })).toThrow("invalid subscribe spec");
    expect(() => normalizeSubscribes({ "topic.news": { handle: () => [] } })).toThrow("invalid subscribe spec");
  });
  test("signal upcast collection errors and success", () => {
    const withUpcast = normalizeMessages("c1", {
      go: {
        schema: s.object({ v: s.int() }),
        upcast: (u: { from: (ver: number, schema: unknown, fn: (old: { v: number }) => unknown) => unknown }) =>
          u.from(1, s.object({ v: s.int() }), (old) => ({ v: old.v + 1 })),
      },
    });
    expect(withUpcast.signalUpcasts.get("go")?.length).toBe(1);
    expect(() => normalizeMessages("c1", { go: { schema: s.object({}), upcast: "nope" } })).toThrow("upcast must be a function");
    expect(() => normalizeMessages("c1", { go: { schema: s.object({}), upcast: () => 42 } })).toThrow("must return u.from");
    expect(() => normalizeMessages("c1", { go: { schema: s.object({}), upcast: () => ({ steps: "nope" }) } })).toThrow(
      "steps must be an array",
    );
    expect(() => normalizeMessages("c1", { go: { schema: s.object({}), upcast: () => ({ from_ver: "x", upcast: () => ({}) }) } })).toThrow(
      "must return u.from",
    );
    expect(() => normalizeMessages("c1", { go: { schema: s.object({}), upcast: () => ({ steps: [{ from_ver: 1 }] }) } })).toThrow(
      "must return u.from",
    );
  });
  test("fixture effect kind and prefetched normalization", () => {
    const fixture = normalizeFixture({
      name: "fx",
      golden: true,
      message: "ping",
      state: null,
      payload: {},
      expect_effects: [{ kind: "Send", target: "other.msg" }],
      prefetched: { slot: { items: [{ id: 1 }] } },
    });
    expect(fixture.prefetched?.["slot"]?.items).toEqual([{ id: 1 }]);
    expect(() =>
      normalizeFixture({ name: "fx", golden: true, message: "ping", state: null, payload: {}, expect_effects: [{ kind: "Bogus" }] }),
    ).toThrow("invalid effect kind");
    expect(() =>
      normalizeFixture({ name: "fx", golden: true, message: "ping", state: null, payload: {}, expect_effects: [], prefetched: "nope" }),
    ).toThrow("prefetched must be a plain object");
    expect(() =>
      normalizeFixture({
        name: "fx",
        golden: true,
        message: "ping",
        state: null,
        payload: {},
        expect_effects: [],
        prefetched: { slot: 5 },
      }),
    ).toThrow("must be { items }");
  });
  test("stale fixture schema_ver and upcastSignal on built module", () => {
    expect(() =>
      cell("stale_cell")
        .doc("stale")
        .singleton()
        .state(s.object({ status: s.string() }))
        .messages({ ping: { schema: s.object({}) } })
        .handlers({ ping: () => [] })
        .fixtures((f) => [
          f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: {}, expect_effects: [], schema_ver: 5 }),
        ])
        .build(),
    ).toThrow("exceeds cell schema_ver");
    const built = cell("sig_upcast")
      .doc("sig upcast")
      .singleton()
      .state(s.object({ status: s.string() }))
      .messages({
        go: {
          schema: s.object({ v: s.int() }),
          upcast: (u) => u.from(1, s.object({ v: s.int() }), (old) => ({ v: old.v + 10 })),
        },
      })
      .handlers({ go: () => [] })
      .fixtures((f) => [f.turn({ name: "go", golden: true, state: null, message: "go", payload: { v: int(1) }, expect_effects: [] })])
      .build();
    expect(built.upcastSignal?.("go", 1, { v: 1 })).toEqual({ v: 11 });
    expect(built.upcastSignal?.("unknown", 1, { v: 1 })).toEqual({ v: 1 });
  });
  test("partition key unprovable with opaque state schema", () => {
    const built = cell("opaque_cell")
      .doc("opaque")
      .partitioned("tenant")
      .state(s.opaque())
      .messages({ ping: { schema: s.object({}) } })
      .handlers({ ping: () => [] })
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: {}, expect_effects: [] })])
      .build();
    expect(built.manifest.id).toBe("opaque_cell");
  });
});

describe("cell runtime ctx effects", () => {
  const buildRuntimeCell = () =>
    cell("runtime_cell")
      .doc("runtime")
      .partitioned("tenant")
      .state(s.object({ status: s.string(), tenant: s.string() }))
      .messages({
        act: { schema: s.object({ tenant: s.string() }), prefetch: { risk: ["probe_view", { account_id: bind.payload("tenant") }] } },
        bad_send: { schema: s.object({ tenant: s.string() }) },
        bad_deliver: { schema: s.object({ tenant: s.string() }) },
        bad_timeout: { schema: s.object({ tenant: s.string() }) },
        async_ret: { schema: s.object({ tenant: s.string() }) },
        scalar_ret: { schema: s.object({ tenant: s.string() }) },
      })
      .handlers({
        act: ({ ctx, views }) => {
          ctx.log("acting");
          const slot = views.risk;
          const fence = slot?.fence();
          return [
            ctx.mutate({ status: "done", tenant: "tenant1" }),
            ctx.send(
              "other_cell.notify",
              { tenant: "tenant1" },
              {
                partition_key: "tenant9",
                deliver_at: 2000,
                reply_to: "runtime_cell.act",
                cancel_key: "ck1",
                dedup_key: "dk1",
                precondition: { expected_epoch: 1 },
              },
            ),
            ctx.cancel("ck0"),
            ctx.cancelSelfCorr(),
            ctx.cancelSelfCorr("corr9"),
            ctx.io("stripe", "capture", { amount: 5 }, "runtime_cell.act"),
            ctx.fail("terminal reason"),
            ...ctx.awaitTimeout("slot1", 500, "runtime_cell.act", { tenant: "tenant1" }),
            ...ctx.awaitIo(
              "stripe",
              "capture",
              { amount: 5 },
              {
                reply_to: "runtime_cell.act",
                timeout_slot: "slot2",
                timeout_ms: 100,
                on_timeout: "runtime_cell.act",
                timeout_payload: { tenant: "tenant1" },
              },
            ),
            ...ctx.awaitIo("stripe", "capture", { amount: 5 }, { reply_to: "runtime_cell.act" }),
            ...ctx.awaitSend(
              "other_cell.notify",
              { tenant: "tenant1" },
              {
                reply_to: "runtime_cell.act",
                timeout_slot: "slot3",
                timeout_ms: 100,
                on_timeout: "runtime_cell.act",
                timeout_payload: { tenant: "tenant1" },
              },
            ),
            ...ctx.awaitSend("other_cell.notify", { tenant: "tenant1" }, { reply_to: "runtime_cell.act" }),
            ctx.send("other_cell.notify", { fence: fence?.view_id ?? "none", one: slot?.one()?.score ?? null }),
            ctx.delete(),
          ];
        },
        bad_send: ({ ctx }) => [ctx.send("topic.news", {}, { partition_key: "k1" })],
        bad_deliver: ({ ctx }) => [ctx.send("other_cell.notify", {}, { deliver_at: Number.NaN })],
        bad_timeout: ({ ctx }) => [...ctx.awaitTimeout("slot", -1, "runtime_cell.act", {})],
        async_ret: () => invalidHandlerReturn(Promise.resolve([])),
        scalar_ret: () => invalidHandlerReturn(42),
      })
      .fixtures((f) => [
        f.turn({ name: "act", golden: true, state: null, message: "act", payload: { tenant: "tenant1" }, expect_effects: [] }),
      ])
      .build();

  test("full ctx surface with prefetched view fence", () => {
    const built = buildRuntimeCell();
    const out: { effects: Record<string, unknown>[]; logs: string[] } = JSON.parse(
      runSerializedTurn(
        built,
        "turn",
        turnRaw("act", {
          risk: {
            items: [{ id: 7 }],
            result_sha256: "a".repeat(64),
            view_id: "risk_view",
            params: { tenant: "tenant1" },
            window: { after_key: "k1" },
          },
        }),
      ),
    );
    expect(out.logs).toEqual(["acting"]);
    const kinds = out.effects.map((e) => e["kind"]);
    expect(kinds).toContain("Mutate");
    expect(kinds).toContain("Cancel");
    expect(kinds).toContain("Io");
    expect(kinds).toContain("Fail");
    const send = out.effects.find((e) => e["target"] === "other_cell:tenant9.notify");
    expect(send?.["deliver_at"]).toBe(2000);
    expect(send?.["reply_to"]).toBe("runtime_cell:tenant1.act");
    expect(send?.["cancel_key"]).toBe("ck1");
    const io = out.effects.find((e) => e["kind"] === "Io");
    expect(io?.["reply_to"]).toBe("runtime_cell:tenant1.act");
  });
  test("ctx error paths and handler return validation", () => {
    const built = buildRuntimeCell();
    expect(() => runSerializedTurn(built, "turn", turnRaw("bad_send"))).toThrow("invalid partition_key override");
    expect(() => runSerializedTurn(built, "turn", turnRaw("bad_deliver"))).toThrow("deliver_at must be finite");
    expect(() => runSerializedTurn(built, "turn", turnRaw("bad_timeout"))).toThrow("timeout delay_ms");
    expect(() => runSerializedTurn(built, "turn", turnRaw("async_ret"))).toThrow("synchronous and pure");
    expect(() => runSerializedTurn(built, "turn", turnRaw("scalar_ret"))).toThrow("must return EffectLike[]");
    expect(() => flattenEffects(Promise.resolve([]))).toThrow("synchronous and pure");
    expect(() => flattenEffects(42)).toThrow("must return EffectLike[]");
  });
});

describe("schema composites, scenario, prefetch bind, resource webhook", () => {
  test("enum/literal/array/ref/ioReply/optional/nullable composites", () => {
    expect(s.enum(["a", "b", 1, true]).node.kind).toBe("enum");
    expect(() => call(loose(s)["enum"], [])).toThrow("enum requires");
    expect(() => call(loose(s)["enum"], ["a", "a"])).toThrow("enum requires");
    expect(s.literal("x").node.kind).toBe("literal");
    expect(s.literal(5).node.kind).toBe("literal");
    expect(() => call(loose(s)["literal"], Number.NaN)).toThrow("invalid literal");
    expect(() => call(loose(s)["literal"], {})).toThrow("invalid literal");
    expect(s.array(s.string()).node.kind).toBe("array");
    expect(() => call(loose(s)["array"], {})).toThrow("requires SchemaDef");
    expect(s.ref("other_cell").node.kind).toBe("primitive");
    expect(() => call(loose(s)["ref"], 5)).toThrow("ref requires cellId");
    expect(s.io_reply("stripe", "capture").node.kind).toBe("io_reply");
    expect(() => call(loose(s)["io_reply"], 5, undefined)).toThrow();
    expect(s.optional(s.string()).node.kind).toBe("optional");
    expect(s.optional(s.optional(s.string())).node.kind).toBe("optional");
    expect(s.nullable(s.string()).node.kind).toBe("nullable");
    expect(() => call(loose(s)["optional"], {})).toThrow("requires SchemaDef");
  });
  test("scenario builder", async () => {
    const spec = scenario("escrow_e2e")
      .scope("tenant1")
      .run(() => undefined);
    expect(spec.id).toBe("escrow_e2e");
    expect(spec.scope_key).toBe("tenant1");
    expect(typeof spec.run).toBe("function");
    expect(() => scenario("../evil")).toThrow("invalid scenario id");
    expect(() => scenario("a/b")).toThrow("invalid scenario id");
    expect(() => call(loose(scenario("ok_id").scope("t1"))["run"], "nope")).toThrow("run must be a function");
  });
  test("prefetch bind descriptor validation", () => {
    expect(normalizePrefetchParams({ a: bind.const("x") }, "slot")).toEqual({ a: { source: "const", value: "x" } });
    expect(() => normalizePrefetchParams({ a: { source: "const", value: { nested: true } } }, "slot")).toThrow(
      "const value must be a scalar",
    );
    expect(() => normalizePrefetchParams({ a: { source: "payload", path: "" } }, "slot")).toThrow("path must be a non-empty string");
    expect(() => normalizePrefetchParams({ a: { source: "state" } }, "slot")).toThrow("path must be a non-empty string");
  });
  test("resource webhook vault_ref and payload_map omission", () => {
    const base = () =>
      resource("res1")
        .http({
          base_url_ref: "endpoint://api",
          auth: { type: "bearer", vault_ref: "vault://tok" },
          rate_limit: { calls_per_min: 10, calls_per_month: 100 },
        })
        .operations({ get: { method: "GET", path: "/x", delivery: "at_most_once", req: s.object({}), res: s.object({}) } });
    const spec = base()
      .webhook({
        signature_header: "x-sig",
        scheme: "hmac_sha256",
        vault_ref: "vault://hook",
        tolerance_seconds: 60,
        target: "cell1.hook",
        scope_key: "t1",
      })
      .build();
    expect(spec.webhook?.payload_map).toBeUndefined();
    expect(() =>
      call(loose(base())["webhook"], {
        signature_header: "x-sig",
        scheme: "hmac_sha256",
        vault_ref: [],
        tolerance_seconds: 60,
        target: "cell1.hook",
        scope_key: "t1",
      }),
    ).toThrow("vault_ref must be");
    expect(() =>
      call(loose(base())["webhook"], {
        signature_header: "x-sig",
        scheme: "hmac_sha256",
        vault_ref: 5,
        tolerance_seconds: 60,
        target: "cell1.hook",
        scope_key: "t1",
      }),
    ).toThrow("vault_ref must be");
  });
});

describe("upcast chain core", () => {
  test("makeUpcastFrom chaining and runUpcastChain bounds", () => {
    const step = makeUpcastFrom([])(1, s.object({ v: s.int() }), (old) => ({ v: old.v + 1 }));
    expect(step.from_ver).toBe(1);
    expect(step.upcast({ v: 1 })).toEqual({ v: 2 });
    const chained = step.from(2, s.object({ v: s.int() }), (old) => ({ v: old.v * 10 }));
    expect(chained.steps?.length).toBe(2);
    expect(() => call(makeUpcastFrom([]), 1, {}, () => ({}))).toThrow("upcast requires SchemaDef");
    expect(() => runUpcastChain([], 2, 5, { v: 1 })).toThrow("invalid upcast from_ver");
    expect(() => runUpcastChain([], 2, 0, { v: 1 })).toThrow("invalid upcast from_ver");
    expect(runUpcastChain([], 2, 2, { v: 1 })).toEqual({ v: 1 });
  });
  test("executeWorkerUpcastCore signal and version mismatch", () => {
    const built = cell("upcast_cell")
      .doc("upcast")
      .singleton()
      .state(s.object({ status: s.string() }))
      .messages({
        go: { schema: s.object({ v: s.int() }), upcast: (u) => u.from(1, s.object({ v: s.int() }), (old) => ({ v: old.v + 1 })) },
      })
      .handlers({ go: () => [] })
      .fixtures((f) => [f.turn({ name: "go", golden: true, state: null, message: "go", payload: { v: int(1) }, expect_effects: [] })])
      .build();
    expect(executeWorkerUpcastCore(built, { kind: "signal", message: "go", from_ver: 1, to_ver: 2, value: { v: 1 } })).toEqual({
      value: { v: 2 },
    });
    const bare = { ...built, upcastSignal: undefined, upcastState: undefined };
    expect(executeWorkerUpcastCore(bare, { kind: "signal", message: "go", from_ver: 1, to_ver: 2, value: { v: 1 } })).toEqual({
      value: { v: 1 },
    });
    expect(executeWorkerUpcastCore(bare, { kind: "state", from_ver: 1, to_ver: 2, value: { status: "x" } })).toEqual({
      value: { status: "x" },
    });
    expect(() => executeWorkerUpcastCore(built, { kind: "state", from_ver: 1, to_ver: 9, value: {} })).toThrow("upcast to_ver 9");
  });
});
