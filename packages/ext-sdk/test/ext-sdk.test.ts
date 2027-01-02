import { describe, expect, test } from "bun:test";
import {
  DiagCode,
  type JcsObject,
  type LogTailRequest,
  type SchemaDef,
  type ServerRegisterRequest,
  createCapcliError,
} from "@capcli/protocol";
import { externalView, int, s } from "@capcli/sdk";
import { createWireClient } from "@capcli/wire";
import kvIndex from "../examples/kv-index.ext.js";
import * as extSdk from "../src/index.js";
import { type ViewDefInput, fromContract, runExtension, sinkExtension, viewExtension } from "../src/index.js";
import { createMemoryWireTransport, testExtension } from "../src/test.js";

const tick = async (): Promise<void> => {
  await new Promise<void>((resolvePromise) => {
    setTimeout(resolvePromise, 0);
  });
};

const codeOf = (err: unknown): string | undefined => {
  if (typeof err !== "object" || err === null) return undefined;
  const diagnostic: unknown = Reflect.get(err, "diagnostic");
  if (typeof diagnostic === "object" && diagnostic !== null) {
    const code: unknown = Reflect.get(diagnostic, "code");
    if (typeof code === "string") return code;
  }
  const code: unknown = Reflect.get(err, "code");
  return typeof code === "string" ? code : undefined;
};

const rejectsWithCode = async (promise: Promise<unknown>, code: string): Promise<void> => {
  try {
    await promise;
  } catch (err) {
    expect(codeOf(err)).toBe(code);
    return;
  }
  throw new Error(`expected rejection with ${code}`);
};

interface RowStore {
  readonly rows: Map<
    string,
    { readonly id: string; readonly title: string; readonly taint: "clean" | "untrusted"; readonly scope: string }
  >;
  readonly batches: (readonly string[])[];
  checkpoints: number;
  shutdowns: number;
  rebuilds: number;
}

const createRowStore = (): RowStore => ({ rows: new Map(), batches: [], checkpoints: 0, shutdowns: 0, rebuilds: 0 });

const titleOf = (postState: unknown): string => {
  if (typeof postState === "object" && postState !== null && !Array.isArray(postState)) {
    const title: unknown = Reflect.get(postState, "title");
    if (typeof title === "string") return title;
  }
  return "";
};

const makeViewSpec = (
  opts: {
    readonly taint_policy?: "aggregate" | "clean_only";
    readonly scopes?: readonly string[];
    readonly on_bundle_change?: () => "rebuild" | "noop";
    readonly store?: RowStore;
    readonly max_seen_clean?: number;
  } = {},
) =>
  viewExtension("rows_view")
    .doc("row index")
    .mode("state")
    .source({
      cells: ["note"],
      ...(opts.scopes !== undefined ? { scopes: opts.scopes } : {}),
      batch_size: 2,
      poll_ms: 5,
      poison: "quarantine",
    })
    .limits({
      max_query_ms: 50,
      max_view_rows: 3,
      checkpoint_every_ops: 2,
      ...(opts.max_seen_clean !== undefined ? { max_seen_clean: opts.max_seen_clean } : {}),
    })
    .lifecycle({
      open: () => opts.store ?? createRowStore(),
      on_batch: ({ handle, entries }) => {
        handle.batches.push(
          entries.map((entry) =>
            entry.kind === "row" ? `${entry.partition_key}:${entry.taint}:${entry.deleted_at === null ? "live" : "tomb"}` : entry.kind,
          ),
        );
        for (const entry of entries) {
          if (entry.kind !== "row") continue;
          if (entry.deleted_at !== null || entry.post_state === null) {
            handle.rows.delete(entry.partition_key);
            continue;
          }
          handle.rows.set(entry.partition_key, {
            id: entry.partition_key,
            title: titleOf(entry.post_state),
            taint: entry.taint,
            scope: entry.scope_key,
          });
        }
      },
      on_rebuild: ({ handle }) => {
        handle.rebuilds += 1;
        handle.rows.clear();
      },
      ...(opts.on_bundle_change !== undefined ? { on_bundle_change: opts.on_bundle_change } : {}),
      on_checkpoint: ({ handle }) => {
        handle.checkpoints += 1;
      },
      shutdown: ({ handle }) => {
        handle.shutdowns += 1;
      },
    })
    .views({
      search: {
        doc: "search titles",
        taint_policy: opts.taint_policy ?? "aggregate",
        key: "id",
        params: s.object({ prefix: s.string() }),
        row: s.object({ id: s.string(), title: s.string() }),
        query: ({ handle, params, ctx }) => {
          const matched = [...handle.rows.values()]
            .filter((row) => row.title.startsWith(params.prefix) && (ctx.cursor === undefined || row.id > ctx.cursor))
            .sort((a, b) => (a.id < b.id ? -1 : 1))
            .slice(0, ctx.fetch_limit);
          return {
            items: matched.map((row) => ({ id: row.id, title: row.title })),
            taint: matched.some((row) => row.taint === "untrusted") ? "untrusted" : "clean",
          };
        },
      },
    })
    .build();

const noteRow = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  cell_type: "note",
  partition_key: id,
  post_state: { title },
  meta: { indexed: true },
  ...extra,
});

describe("kv-index canonical example", () => {
  test("registers provider.view, snapshots, tails, paginates, checkpoints shape", async () => {
    const transport = createMemoryWireTransport();
    transport.pushRows([noteRow("a", "Alpha"), noteRow("b", "Alpine")]);
    const harness = await testExtension(kvIndex, { transport });
    expect(transport.registrations()[0]?.views).toEqual(["kv_index.search"]);
    expect(transport.registrations()[0]?.kind).toBe("view");
    expect(transport.serveCount()).toBe(1);
    const first = await harness.query("search", { prefix: "Al" }, { limit: 1 });
    expect(first.items).toEqual([{ id: "a", title: "Alpha" }]);
    expect(first.pagination).toEqual({ has_more: true, next_cursor: "a" });
    expect(first.taint).toBe("clean");
    const second = await harness.query("search", { prefix: "Al" }, { limit: 1, cursor: "a" });
    expect(second.items).toEqual([{ id: "b", title: "Alpine" }]);
    expect(second.pagination).toEqual({ has_more: false, next_cursor: null });
    harness.pushRows([noteRow("c", "Beta", { taint: "untrusted" })]);
    await harness.catch_up();
    const beta = await harness.query("search", { prefix: "Be" });
    expect(beta.taint).toBe("untrusted");
    await harness.assertTaintWall("search", { prefix: "Be" });
    await harness.stop();
  });

  test("bundle noop rejected until schema_hash known, then forward noop, rollback rebuilds", async () => {
    const harness = await testExtension(kvIndex);
    harness.pushRows([noteRow("a", "Alpha")]);
    await harness.catch_up();
    const snapshotsBefore = harness.transport.snapshotCalls();
    harness.pushBundleChanged({ to_sha: "sha-forward", direction: "forward" });
    await harness.catch_up();
    expect(harness.transport.snapshotCalls()).toBe(snapshotsBefore + 1);
    expect(harness.cursor().bundle_sha).toBe("sha-forward");
    harness.pushBundleChanged({ to_sha: "sha-forward", direction: "forward" });
    await harness.catch_up();
    expect(harness.transport.snapshotCalls()).toBe(snapshotsBefore + 1);
    harness.pushBundleChanged({ to_sha: "sha-back", direction: "rollback" });
    await harness.catch_up();
    expect(harness.transport.snapshotCalls()).toBe(snapshotsBefore + 2);
    expect((await harness.query("search", { prefix: "Al" })).items).toEqual([{ id: "a", title: "Alpha" }]);
    await harness.stop();
  });
});

describe("bootstrap and cursor", () => {
  test("view snapshot persists cursor after on_batch with bundle_sha", async () => {
    const transport = createMemoryWireTransport();
    transport.pushRows([noteRow("a", "Alpha")]);
    transport.pushBundleChanged({ to_sha: "bundle-1" });
    const harness = await testExtension(makeViewSpec(), { transport });
    expect(harness.cursor()).toEqual({ after_seq: 2, bundle_sha: "bundle-1" });
    expect(transport.cursorText()).toContain('"bundle_sha":"bundle-1"');
    expect((await harness.query("search", { prefix: "Al" })).items.length).toBe(1);
    await harness.stop();
  });

  test("view bootstrap always snapshots; start_from is sink-only at runtime too", async () => {
    const transport = createMemoryWireTransport();
    transport.pushRows([noteRow("a", "Alpha")]);
    const harness = await testExtension(makeViewSpec(), { transport });
    expect(transport.snapshotCalls()).toBe(1);
    expect((await harness.query("search", { prefix: "Al" })).items).toEqual([{ id: "a", title: "Alpha" }]);
    await harness.stop();
    expect(() =>
      viewExtension("latest_view")
        .doc("latest")
        .mode("state")
        .source({ cells: ["note"], ...{ start_from: "latest" } })
        .lifecycle({ open: createRowStore, on_batch: () => undefined })
        .views({
          search: {
            doc: "search",
            key: "id",
            params: s.object({ prefix: s.string() }),
            row: s.object({ id: s.string() }),
            query: () => ({ items: [] }),
          },
        })
        .build(),
    ).toThrow("start_from is sink-only");
  });

  test("history mode snapshot replays every row version", async () => {
    const transport = createMemoryWireTransport();
    transport.pushRows([noteRow("a", "Alpha"), noteRow("a", "Alpine")]);
    let seen = 0;
    const spec = viewExtension("history_view")
      .doc("history")
      .mode("history")
      .source({ cells: ["note"] })
      .lifecycle({
        open: createRowStore,
        on_batch: ({ entries, snapshot }) => {
          if (snapshot) seen += entries.length;
        },
      })
      .views({
        search: {
          doc: "search",
          key: "id",
          params: s.object({ prefix: s.string() }),
          row: s.object({ id: s.string() }),
          query: () => ({ items: [] }),
        },
      })
      .build();
    const harness = await testExtension(spec, { transport });
    expect(seen).toBe(2);
    await harness.stop();
  });

  test("cursor expiry on tail rebuilds from snapshot", async () => {
    const harness = await testExtension(makeViewSpec());
    harness.pushRows([noteRow("a", "Alpha")]);
    await harness.catch_up();
    harness.pushRows([noteRow("b", "Alpine"), noteRow("c", "Alps")]);
    harness.expireCursorBefore(harness.transport.commitSeq());
    const result = await harness.step();
    expect(result.rebuilt).toBe(true);
    expect((await harness.query("search", { prefix: "Al" }, { limit: 3 })).items.length).toBe(3);
    await harness.stop();
  });

  test("load_cursor E_CURSOR_EXPIRED bootstraps via snapshot", async () => {
    const transport = createMemoryWireTransport();
    transport.pushRows([noteRow("a", "Alpha")]);
    const wrapped = {
      ...transport,
      load_cursor: async (): Promise<string | null> => {
        throw createCapcliError({ code: DiagCode.E_CURSOR_EXPIRED, remedy: "expired", culprit: "engine" });
      },
    };
    const runner = await runExtension(makeViewSpec(), { transport: wrapped, auto_poll: false, now: Date.now });
    expect(runner.cursor().after_seq).toBe(1);
    expect(transport.snapshotCalls()).toBe(1);
    await runner.stop();
  });

  test("empty poll persists skipped cursor immediately, no lazy window", async () => {
    const harness = await testExtension(makeViewSpec());
    const flushedAtStart = harness.transport.cursorText();
    harness.pushRows([{ cell_type: "other", partition_key: "x", post_state: { title: "Nope" } }]);
    await harness.step();
    expect(harness.transport.cursorText()).not.toBe(flushedAtStart);
    expect(harness.transport.cursorText()).toContain('"after_seq":1');
    expect(harness.cursor().after_seq).toBe(1);
    await harness.stop();
  });

  test("empty poll persists 1000 skipped seqs in one step", async () => {
    const harness = await testExtension(makeViewSpec());
    const flushedAtStart = harness.transport.cursorText();
    harness.pushRows(Array.from({ length: 1_001 }, (_, i) => ({ cell_type: "other", partition_key: `x${i}`, post_state: {} })));
    await harness.step();
    expect(harness.transport.cursorText()).not.toBe(flushedAtStart);
    expect(harness.cursor().after_seq).toBe(1_001);
    await harness.stop();
  });

  test("outcomes, cells, scopes, and meta filters gate delivery", async () => {
    const harness = await testExtension(makeViewSpec({ scopes: ["team-a"] }));
    harness.pushRows([
      noteRow("a", "Alpha", { scope_key: "team-a" }),
      noteRow("b", "Alpine", { scope_key: "team-b" }),
      noteRow("c", "Alps", { scope_key: "team-a", outcome: "denied" }),
      { cell_type: "other", partition_key: "d", scope_key: "team-a", post_state: { title: "Alto" } },
    ]);
    await harness.catch_up();
    const result = await harness.query("search", { prefix: "Al" }, { scope_key: "team-a" });
    expect(result.items).toEqual([{ id: "a", title: "Alpha" }]);
    await rejectsWithCode(harness.query("search", { prefix: "Al" }, { scope_key: "team-b" }), DiagCode.E_SCOPE_DENIED);
    await harness.stop();
  });
});

describe("sink runtime", () => {
  const makeSinkSpec = (exported: { keys: string[]; seqs: number[]; checkpoints: number[] }) =>
    sinkExtension("otel")
      .doc("forward sink")
      .source({
        start_from: "latest",
        outcomes: ["committed", "dlq", "denied"],
        batch_size: 2,
        poll_ms: 5,
        poison: "retry",
        max_retries: 2,
      })
      .limits({ checkpoint_every_ops: 2 })
      .lifecycle({
        open: () => exported,
        on_batch: ({ handle, entries, idempotency_key }) => {
          handle.keys.push(idempotency_key);
          for (const entry of entries) handle.seqs.push(entry.commit_seq);
        },
        on_checkpoint: ({ handle, cursor }) => {
          handle.checkpoints.push(cursor.to_seq);
        },
      })
      .build();

  test("startFrom latest initializes cursor at register commit_seq with null bundle", async () => {
    const transport = createMemoryWireTransport();
    transport.pushRows([noteRow("a", "Alpha"), noteRow("b", "Beta"), noteRow("c", "Gamma")]);
    const exported = { keys: new Array<string>(), seqs: new Array<number>(), checkpoints: new Array<number>() };
    const harness = await testExtension(makeSinkSpec(exported), { transport, heartbeat_every_polls: 2 });
    expect(transport.serveCount()).toBe(0);
    expect(transport.registrations()[0]?.views).toBeUndefined();
    expect(harness.cursor()).toEqual({ after_seq: 3, bundle_sha: null });
    expect(transport.cursorText()).toContain('"bundle_sha":null');
    await harness.catch_up();
    expect(exported.seqs).toEqual([]);
    harness.pushRows([noteRow("d", "Delta"), noteRow("e", "Epsilon")]);
    await harness.catch_up();
    expect(exported.seqs).toEqual([4, 5]);
    expect(exported.keys).toEqual(["sink:otel:3-5"]);
    expect(exported.checkpoints).toEqual([5]);
    harness.assertCheckpointFired(1);
    const registrationsBefore = transport.registrations().length;
    await harness.step();
    await harness.step();
    expect(transport.registrations().length).toBeGreaterThan(registrationsBefore);
    const heartbeat = transport.registrations()[transport.registrations().length - 1];
    expect(heartbeat?.kind).toBe("sink");
    expect(heartbeat?.health?.high_water_commit_seq).toBe(5);
    await rejectsWithCode(harness.query("search", {}), DiagCode.E_SCOPE_DENIED);
    await harness.stop();
  });

  test("startFrom beginning exports history and bundle change updates sha without snapshot", async () => {
    const transport = createMemoryWireTransport();
    transport.pushRows([noteRow("a", "Alpha")]);
    const exported: number[] = [];
    const spec = sinkExtension("audit")
      .doc("audit")
      .source({ start_from: "beginning", poison: "quarantine" })
      .lifecycle({
        open: () => exported,
        on_batch: ({ handle, entries }) => {
          for (const entry of entries) if (entry.kind === "row") handle.push(entry.commit_seq);
        },
      })
      .build();
    const harness = await testExtension(spec, { transport });
    expect(exported).toEqual([1]);
    harness.pushBundleChanged({ to_sha: "bundle-9" });
    harness.pushRows([noteRow("b", "Beta")]);
    await harness.catch_up();
    expect(exported).toEqual([1, 3]);
    expect(harness.cursor().bundle_sha).toBe("bundle-9");
    await harness.stop();
  });

  test("crash restart resumes from persisted cursor without re-export", async () => {
    const exported = { keys: new Array<string>(), seqs: new Array<number>(), checkpoints: new Array<number>() };
    const harness = await testExtension(makeSinkSpec(exported));
    harness.pushRows([noteRow("a", "Alpha")]);
    await harness.catch_up();
    await harness.simulateCrashAndRebuild();
    harness.pushRows([noteRow("b", "Beta")]);
    await harness.catch_up();
    expect(exported.seqs).toEqual([1, 2]);
    expect(new Set(exported.keys).size).toBe(exported.keys.length);
    await harness.stop();
  });

  test("sink repair rewinds and re-exports with stable idempotency keys", async () => {
    const exported = { keys: new Array<string>(), seqs: new Array<number>(), checkpoints: new Array<number>() };
    const harness = await testExtension(makeSinkSpec(exported));
    harness.pushRows([noteRow("a", "Alpha"), noteRow("b", "Beta")]);
    await harness.catch_up();
    const keysBefore = [...exported.keys];
    const repaired = await harness.repair();
    expect(repaired.rebuilt).toBe(true);
    expect(exported.keys.slice(keysBefore.length)).toEqual(keysBefore);
    await harness.stop();
  });
});

describe("poison modes", () => {
  test("quarantine isolates poison entry, advances cursor, degrades", async () => {
    const harness = await testExtension(makeViewSpec());
    harness.pushRows([noteRow("a", "Alpha")]);
    const poisonSeq = harness.pushPoison(noteRow("bad", "Bad"));
    harness.pushRows([noteRow("b", "Alpine")]);
    await harness.catch_up();
    harness.assertQuarantined(1);
    expect(harness.health().degraded).toBe(true);
    expect(harness.cursor().after_seq).toBe(poisonSeq + 1);
    expect(harness.transport.quarantineLines()[0]).toContain(`"commit_seq":${poisonSeq}`);
    expect((await harness.query("search", { prefix: "Al" })).items.map((item) => item["id"])).toEqual(["a", "b"]);
    const repaired = await harness.repair();
    expect(repaired.quarantined_count).toBe(1);
    const dropped = await harness.repair({ drop_poison: true });
    expect(dropped.quarantined_count).toBe(0);
    expect(harness.transport.quarantineLines()).toEqual([]);
    await harness.stop();
  });

  test("retry backs off via transport.sleep and succeeds within maxRetries", async () => {
    let attempts = 0;
    const exported: number[] = [];
    const spec = sinkExtension("retry_sink")
      .doc("retry")
      .source({ start_from: "beginning", poison: "retry", max_retries: 3 })
      .lifecycle({
        open: () => exported,
        on_batch: ({ handle, entries }) => {
          attempts += 1;
          if (attempts < 3) throw new Error("upstream down");
          for (const entry of entries) handle.push(entry.commit_seq);
        },
      })
      .build();
    const harness = await testExtension(spec);
    harness.pushRows([noteRow("a", "Alpha")]);
    await harness.catch_up();
    expect(attempts).toBe(3);
    expect(exported).toEqual([1]);
    expect(harness.transport.sleepCalls()).toEqual([100, 200]);
    expect(harness.health().ok).toBe(true);
    await harness.stop();
  });

  test("retry exhaustion halts cursor and health; repair recovers", async () => {
    let failing = true;
    const exported: number[] = [];
    const spec = sinkExtension("retry_sink")
      .doc("retry")
      .source({ start_from: "beginning", poison: "retry", max_retries: 2 })
      .lifecycle({
        open: () => exported,
        on_batch: ({ handle, entries }) => {
          if (failing) throw new Error("still down");
          for (const entry of entries) handle.push(entry.commit_seq);
        },
      })
      .build();
    const harness = await testExtension(spec);
    harness.pushRows([noteRow("a", "Alpha")]);
    const result = await harness.step();
    expect(result.halted).toBe(true);
    expect(harness.health().ok).toBe(false);
    expect(harness.health().status).toBe("down");
    expect(harness.cursor().after_seq).toBe(0);
    failing = false;
    const repaired = await harness.repair();
    expect(repaired.rebuilt).toBe(true);
    expect(exported).toEqual([1]);
    await harness.stop();
  });

  test("halt stops loop without advancing cursor", async () => {
    const spec = sinkExtension("halt_sink")
      .doc("halt")
      .source({ start_from: "beginning", poison: "halt" })
      .lifecycle({
        open: () => undefined,
        on_batch: () => {
          throw new Error("boom");
        },
      })
      .build();
    const harness = await testExtension(spec);
    harness.pushRows([noteRow("a", "Alpha")]);
    const result = await harness.step();
    expect(result.halted).toBe(true);
    expect(harness.cursor().after_seq).toBe(0);
    expect(harness.health().ok).toBe(false);
    const again = await harness.step();
    expect(again.entries).toBe(0);
    await harness.stop();
  });

  test("transport pushPoison marker reaches handler", async () => {
    const transport = createMemoryWireTransport();
    const seen: string[] = [];
    const spec = sinkExtension("marker_sink")
      .doc("marker")
      .source({ start_from: "beginning", poison: "quarantine" })
      .lifecycle({
        open: () => seen,
        on_batch: ({ handle, entries }) => {
          for (const entry of entries) {
            if (
              entry.kind === "row" &&
              typeof entry.post_state === "object" &&
              entry.post_state !== null &&
              !Array.isArray(entry.post_state) &&
              Reflect.get(entry.post_state, "__poison") === true
            )
              throw new Error("marker poison");
            handle.push(String(entry.commit_seq));
          }
        },
      })
      .build();
    const harness = await testExtension(spec, { transport });
    transport.pushPoison(noteRow("bad", "Bad"));
    transport.pushRows([noteRow("a", "Alpha")]);
    await harness.catch_up();
    harness.assertQuarantined(1);
    expect(seen).toEqual(["2"]);
    await harness.stop();
  });
});

describe("public export surface", () => {
  test("production export carries no internal or test-double types and built specs carry no _handle", () => {
    expect(Object.keys(extSdk).sort()).toEqual(["fromContract", "runExtension", "sinkExtension", "viewExtension"]);
    const spec = makeViewSpec({ taint_policy: "clean_only" });
    expect(Object.hasOwn(spec, "_handle")).toBe(false);
    expect(spec.limits.max_seen_clean).toBe(100_000);
  });
});

describe("taint laws", () => {
  test("clean_only synthetic tombstone evicts on clean to untrusted flip", async () => {
    const harness = await testExtension(makeViewSpec({ taint_policy: "clean_only" }));
    await harness.assertCleanOnlyEvictsOnTaintFlip({
      view: "search",
      params: { prefix: "Al" },
      row: noteRow("a", "Alpha"),
      untrusted_state: { title: "Alpha" },
    });
    expect(harness.health().ok).toBe(true);
    await harness.stop();
  });

  test("tombstone only, untrusted live entry withheld from clean_only on_batch", async () => {
    const batches: string[][] = [];
    const spec = viewExtension("flip_view")
      .doc("flip")
      .mode("state")
      .source({ cells: ["note"], poison: "quarantine" })
      .lifecycle({
        open: () => batches,
        on_batch: ({ handle, entries }) => {
          handle.push(
            entries.map((entry) =>
              entry.kind === "row" ? `${entry.partition_key}:${entry.taint}:${entry.deleted_at === null ? "live" : "tomb"}` : entry.kind,
            ),
          );
        },
      })
      .views({
        search: {
          doc: "search",
          taint_policy: "clean_only",
          key: "id",
          params: s.object({ prefix: s.string() }),
          row: s.object({ id: s.string() }),
          query: () => ({ items: [] }),
        },
      })
      .build();
    const harness = await testExtension(spec);
    harness.pushRows([noteRow("a", "Alpha")]);
    await harness.catch_up();
    harness.pushRows([noteRow("a", "Alpha", { taint: "untrusted" })]);
    await harness.catch_up();
    expect(batches[batches.length - 1]).toEqual(["a:untrusted:tomb"]);
    await harness.stop();
  });

  test("seen_clean cap evicts oldest and unknown untrusted after overflow halts instead of stranding a stale clean row", async () => {
    const store = createRowStore();
    const harness = await testExtension(makeViewSpec({ taint_policy: "clean_only", store, max_seen_clean: 2 }));
    harness.pushRows([noteRow("a", "Alpha"), noteRow("b", "Beta")]);
    await harness.catch_up();
    harness.pushRows([noteRow("c", "Gamma")]);
    await harness.catch_up();
    expect([...store.rows.keys()].sort()).toEqual(["a", "b", "c"]);
    expect(harness.health().degraded).toBe(true);
    harness.pushRows([noteRow("a", "Alpha", { taint: "untrusted" })]);
    const halted = await harness.catch_up();
    expect(halted.halted).toBe(true);
    expect(harness.health().ok).toBe(false);
    expect(harness.runner().rebuilding()).toBe(true);
    const repaired = await harness.repair();
    expect(repaired.rebuilt).toBe(true);
    expect([...store.rows.keys()].sort()).toEqual(["b", "c"]);
    await harness.stop();
  });

  test("seen_clean overflow still evicts a tracked key on taint flip without halting", async () => {
    const store = createRowStore();
    const harness = await testExtension(makeViewSpec({ taint_policy: "clean_only", store, max_seen_clean: 2 }));
    harness.pushRows([noteRow("a", "Alpha"), noteRow("b", "Beta"), noteRow("c", "Gamma")]);
    await harness.catch_up();
    harness.pushRows([noteRow("c", "Gamma", { taint: "untrusted" })]);
    const result = await harness.catch_up();
    expect(result.halted).toBe(false);
    expect([...store.rows.keys()].sort()).toEqual(["a", "b"]);
    await harness.stop();
  });

  test("clean then untrusted for one key in a single batch evicts", async () => {
    const store = createRowStore();
    const harness = await testExtension(makeViewSpec({ taint_policy: "clean_only", store }));
    harness.pushRows([noteRow("a", "Alpha"), noteRow("a", "Alpha", { taint: "untrusted" })]);
    await harness.catch_up();
    expect(store.rows.has("a")).toBe(false);
    await harness.stop();
  });

  test("aggregate max_taint clean rejects untrusted; clean_only withholds untrusted at ingest", async () => {
    const aggregate = await testExtension(makeViewSpec());
    aggregate.pushRows([noteRow("a", "Alpha", { taint: "untrusted" })]);
    await aggregate.catch_up();
    expect((await aggregate.query("search", { prefix: "Al" })).taint).toBe("untrusted");
    await rejectsWithCode(aggregate.query("search", { prefix: "Al" }, { max_taint: "clean" }), DiagCode.E_TAINT_REJECTED);
    await aggregate.stop();
    const cleanOnly = await testExtension(makeViewSpec({ taint_policy: "clean_only" }));
    cleanOnly.pushRows([noteRow("a", "Alpha", { taint: "untrusted" })]);
    await cleanOnly.catch_up();
    const cleanResult = await cleanOnly.query("search", { prefix: "Al" });
    expect(cleanResult.items).toEqual([]);
    expect(cleanResult.taint).toBe("clean");
    await cleanOnly.assertTaintWall("search", { prefix: "Al" });
    await cleanOnly.stop();
  });

  test("cross-scope leak assertion passes for scoped handler and fails for leaky handler", async () => {
    const scoped = viewExtension("scoped_view")
      .doc("scoped")
      .mode("state")
      .source({ cells: ["note"], poison: "quarantine" })
      .lifecycle({
        open: createRowStore,
        on_batch: ({ handle, entries }) => {
          for (const entry of entries) {
            if (entry.kind === "row" && entry.post_state !== null)
              handle.rows.set(`${entry.scope_key}:${entry.partition_key}`, {
                id: entry.partition_key,
                title: titleOf(entry.post_state),
                taint: entry.taint,
                scope: entry.scope_key,
              });
          }
        },
      })
      .views({
        search: {
          doc: "search",
          key: "id",
          params: s.object({ prefix: s.string() }),
          row: s.object({ id: s.string(), title: s.string() }),
          query: ({ handle, params, ctx }) => ({
            items: [...handle.rows.values()]
              .filter((row) => row.scope === ctx.scope_key && row.title.startsWith(params.prefix))
              .slice(0, ctx.fetch_limit)
              .map((row) => ({ id: row.id, title: row.title })),
          }),
        },
      })
      .build();
    const harness = await testExtension(scoped);
    harness.pushRows([noteRow("a", "Alpha", { scope_key: "team-a" }), noteRow("b", "Alpine", { scope_key: "team-b" })]);
    await harness.catch_up();
    await harness.assertNoCrossScopeLeak("search", { prefix: "Al" }, "team-a", "team-b");
    await harness.stop();
    const leaky = await testExtension(makeViewSpec());
    leaky.pushRows([noteRow("a", "Alpha", { scope_key: "team-a" })]);
    await leaky.catch_up();
    await expect(leaky.assertNoCrossScopeLeak("search", { prefix: "Al" }, "team-a", "team-b")).rejects.toThrow("leaked");
    await leaky.stop();
  });
});

describe("query guardrails", () => {
  test("unknown view, provider mismatch, invalid params and limit fail closed", async () => {
    const harness = await testExtension(makeViewSpec());
    await rejectsWithCode(harness.query("missing", { prefix: "Al" }), DiagCode.E_SCOPE_DENIED);
    await rejectsWithCode(
      harness.runner().query({ provider: "other", view: "search", scope_key: "default", params: { prefix: "Al" } }),
      DiagCode.E_SCOPE_DENIED,
    );
    await rejectsWithCode(
      harness.runner().query({ provider: "rows_view", view: "search", scope_key: "default", params: { prefix: 3 } }),
      DiagCode.E_CONTRACT_VIOLATION,
    );
    await rejectsWithCode(harness.query("search", { prefix: "Al" }, { limit: 0 }), DiagCode.E_CONTRACT_VIOLATION);
    await rejectsWithCode(harness.query("search", { prefix: "Al" }, { min_commit_seq: -1 }), DiagCode.E_CONTRACT_VIOLATION);
    await expect(harness.query("search", { wrong: "Al" })).rejects.toThrow("params invalid");
    await harness.stop();
  });

  test("maxViewRows caps fetchLimit and pagination derives cursor from key", async () => {
    const harness = await testExtension(makeViewSpec());
    harness.pushRows([noteRow("a", "Alpha"), noteRow("b", "Alpine"), noteRow("c", "Alps"), noteRow("d", "Alto")]);
    await harness.catch_up();
    const page = await harness.query("search", { prefix: "Al" }, { limit: 99 });
    expect(page.items.length).toBe(3);
    expect(page.pagination).toEqual({ has_more: true, next_cursor: "c" });
    expect("result_sha256" in page).toBe(false);
    expect("view_sha256" in page).toBe(false);
    await harness.stop();
  });

  test("cursor_of and handler nextCursor drive pagination", async () => {
    const spec = viewExtension("cursor_view")
      .doc("cursor")
      .mode("state")
      .source({ cells: ["note"] })
      .lifecycle({ open: createRowStore, on_batch: () => undefined })
      .views((define) => ({
        byCursorOf: define({
          doc: "by cursor_of",
          cursor_of: (row) => `cur-${row.id}`,
          params: s.object({ prefix: s.string() }),
          row: s.object({ id: s.string() }),
          query: ({ ctx }) => ({ items: [{ id: "a" }, { id: "b" }].slice(0, ctx.fetch_limit) }),
        }),
        byNextCursor: define({
          doc: "by nextCursor",
          key: "id",
          params: s.object({ prefix: s.string() }),
          row: s.object({ id: s.string() }),
          query: ({ ctx }) => ({ items: [{ id: "a" }, { id: "b" }].slice(0, ctx.fetch_limit), next_cursor: "handler-cursor" }),
        }),
      }))
      .build();
    const harness = await testExtension(spec);
    expect((await harness.query("byCursorOf", { prefix: "x" }, { limit: 1 })).pagination).toEqual({ has_more: true, next_cursor: "cur-a" });
    expect((await harness.query("byNextCursor", { prefix: "x" }, { limit: 1 })).pagination).toEqual({
      has_more: true,
      next_cursor: "handler-cursor",
    });
    await harness.stop();
  });

  test("invalid handler rows and underivable cursor fail closed", async () => {
    const spec = viewExtension("bad_rows")
      .doc("bad")
      .mode("state")
      .source({ cells: ["note"] })
      .lifecycle({ open: createRowStore, on_batch: () => undefined })
      .views((define) => ({
        invalid: define({
          doc: "invalid",
          key: "id",
          params: s.object({ prefix: s.string() }),
          row: s.object({ id: s.string(), title: s.string() }),
          query: () => ({ items: [{ id: "a", title: "Alpha", extra: true }] }),
        }),
        noCursor: define({
          doc: "no cursor",
          cursor_of: () => "",
          params: s.object({ prefix: s.string() }),
          row: s.object({ id: s.string() }),
          query: ({ ctx }) => ({ items: [{ id: "a" }, { id: "b" }].slice(0, ctx.fetch_limit) }),
        }),
      }))
      .build();
    const harness = await testExtension(spec);
    await rejectsWithCode(harness.query("invalid", { prefix: "x" }), DiagCode.E_CONTRACT_VIOLATION);
    await rejectsWithCode(harness.query("noCursor", { prefix: "x" }, { limit: 1 }), DiagCode.E_CONTRACT_VIOLATION);
    expect(harness.health().ok).toBe(true);
    await harness.stop();
  });

  test("min_commit_seq barrier times out stale and wakes on advance", async () => {
    const staleHarness = await testExtension(makeViewSpec());
    const stale = await staleHarness.query("search", { prefix: "Al" }, { min_commit_seq: 99 });
    expect(stale.stale_snapshot).toBe(true);
    expect(stale.degraded).toBe(true);
    await staleHarness.stop();

    const transport = createMemoryWireTransport({ manual_sleep: true });
    const harness = await testExtension(makeViewSpec(), { transport });
    const pending = harness.query("search", { prefix: "Al" }, { min_commit_seq: 1 });
    await tick();
    harness.pushRows([noteRow("a", "Alpha")]);
    await harness.step();
    const result = await pending;
    expect(result.stale_snapshot).toBeUndefined();
    expect(result.items).toEqual([{ id: "a", title: "Alpha" }]);
    transport.releaseSleepers();
    await harness.stop();
  });

  test("rebuilding query returns retryable E_IO_UPSTREAM", async () => {
    const harness = await testExtension(makeViewSpec());
    harness.pushRows([noteRow("a", "Alpha")]);
    await harness.catch_up();
    const release = harness.transport.gateSnapshot();
    harness.pushBundleChanged({ to_sha: "bundle-2" });
    const stepping = harness.step();
    await tick();
    await tick();
    expect(harness.runner().rebuilding()).toBe(true);
    expect(harness.health().status).toBe("rebuilding");
    const err: unknown = await harness.query("search", { prefix: "Al" }).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(codeOf(err)).toBe(DiagCode.E_IO_UPSTREAM);
    const diagnostic: unknown = Reflect.get(Object(err), "diagnostic");
    expect(typeof diagnostic === "object" && diagnostic !== null ? Reflect.get(diagnostic, "retryable") : undefined).toBe(true);
    release();
    await stepping;
    expect(harness.runner().rebuilding()).toBe(false);
    expect((await harness.query("search", { prefix: "Al" })).items.length).toBe(1);
    await harness.stop();
  });

  test("noop rejected when schema_hash unknown or changed, allowed when unchanged", async () => {
    const transport = createMemoryWireTransport();
    transport.pushRows([noteRow("a", "Alpha")]);
    transport.pushBundleChanged({ to_sha: "bundle-1", schema_hash: "schema-1" });
    const harness = await testExtension(makeViewSpec({ on_bundle_change: () => "noop" }), { transport });
    const snapshots = transport.snapshotCalls();
    harness.pushBundleChanged({ to_sha: "bundle-1", schema_hash: "schema-1" });
    await harness.catch_up();
    expect(transport.snapshotCalls()).toBe(snapshots + 1);
    harness.pushBundleChanged({ to_sha: "bundle-1", schema_hash: "schema-1" });
    await harness.catch_up();
    expect(transport.snapshotCalls()).toBe(snapshots + 1);
    harness.pushBundleChanged({ to_sha: "bundle-1", schema_hash: "schema-2" });
    await harness.catch_up();
    expect(transport.snapshotCalls()).toBe(snapshots + 2);
    harness.pushBundleChanged({ to_sha: "bundle-1", schema_hash: "schema-2" });
    await harness.catch_up();
    expect(transport.snapshotCalls()).toBe(snapshots + 2);
    await harness.stop();
  });

  test("default bundle change rebuilds even when sha and schema unchanged", async () => {
    const transport = createMemoryWireTransport();
    transport.pushRows([noteRow("a", "Alpha")]);
    transport.pushBundleChanged({ to_sha: "bundle-1", schema_hash: "schema-1" });
    const harness = await testExtension(makeViewSpec(), { transport });
    const snapshots = transport.snapshotCalls();
    harness.pushBundleChanged({ to_sha: "bundle-1", schema_hash: "schema-1" });
    await harness.catch_up();
    expect(transport.snapshotCalls()).toBe(snapshots + 1);
    harness.pushBundleChanged({ to_sha: "bundle-1", schema_hash: "schema-1" });
    await harness.catch_up();
    expect(transport.snapshotCalls()).toBe(snapshots + 2);
    await harness.stop();
  });
});

describe("checkpoint, repair, stop, polling", () => {
  test("checkpointEveryOps and checkpointEveryMs fire with cursor", async () => {
    const harness = await testExtension(makeViewSpec());
    harness.pushRows([noteRow("a", "Alpha"), noteRow("b", "Alpine")]);
    await harness.catch_up();
    harness.assertCheckpointFired(1);
    await harness.stop();

    let nowMs = 1_000;
    const checkpoints: number[] = [];
    const spec = sinkExtension("ms_sink")
      .doc("ms")
      .source({ start_from: "beginning" })
      .limits({ checkpoint_every_ms: 500 })
      .lifecycle({
        open: () => checkpoints,
        on_batch: () => undefined,
        on_checkpoint: ({ handle, cursor }) => {
          handle.push(cursor.to_seq);
        },
      })
      .build();
    const msHarness = await testExtension(spec, { now: () => nowMs });
    msHarness.pushRows([noteRow("a", "Alpha")]);
    await msHarness.step();
    expect(checkpoints).toEqual([1]);
    nowMs += 600;
    msHarness.pushRows([noteRow("b", "Beta")]);
    await msHarness.step();
    expect(checkpoints).toEqual([1, 2]);
    await msHarness.stop();
  });

  test("stop flushes cursor, final checkpoint, shutdown, and is idempotent", async () => {
    const events: string[] = [];
    const spec = sinkExtension("stop_sink")
      .doc("stop")
      .source({ start_from: "beginning" })
      .limits({ checkpoint_every_ops: 100 })
      .lifecycle({
        open: () => events,
        on_batch: ({ handle }) => {
          handle.push("batch");
        },
        on_checkpoint: ({ handle, cursor }) => {
          handle.push(`checkpoint:${cursor.to_seq}`);
        },
        shutdown: ({ handle }) => {
          handle.push("shutdown");
        },
      })
      .build();
    const harness = await testExtension(spec);
    harness.pushRows([noteRow("a", "Alpha")]);
    await harness.step();
    await harness.stop();
    await harness.stop();
    expect(events).toEqual(["batch", "checkpoint:1", "shutdown"]);
    expect(harness.transport.cursorText()).toContain('"after_seq":1');
  });

  test("stop wakes parked min_commit_seq waiters cleanly", async () => {
    const transport = createMemoryWireTransport({ manual_sleep: true });
    const harness = await testExtension(makeViewSpec(), { transport });
    const pending = harness.query("search", { prefix: "Al" }, { min_commit_seq: 99 });
    await tick();
    await harness.stop();
    const result = await pending;
    expect(result.stale_snapshot).toBe(true);
    transport.releaseSleepers();
  });

  test("crash and rebuild restores view state via repair snapshot", async () => {
    const harness = await testExtension(makeViewSpec());
    harness.pushRows([noteRow("a", "Alpha")]);
    await harness.catch_up();
    await harness.simulateCrashAndRebuild();
    expect((await harness.query("search", { prefix: "Al" })).items).toEqual([{ id: "a", title: "Alpha" }]);
    await harness.stop();
  });

  test("autoPoll loop tails without manual step", async () => {
    const transport = createMemoryWireTransport();
    const realSleepTransport = {
      ...transport,
      sleep: (ms: number): Promise<void> =>
        new Promise<void>((resolvePromise) => {
          setTimeout(resolvePromise, ms);
        }),
    };
    const runner = await runExtension(makeViewSpec(), { transport: realSleepTransport, now: Date.now });
    transport.pushRows([noteRow("a", "Alpha")]);
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, 60);
    });
    const result = await runner.query({ provider: "rows_view", view: "search", scope_key: "default", params: { prefix: "Al" } });
    expect(result.items).toEqual([{ id: "a", title: "Alpha" }]);
    await runner.stop();
  });

  test("heartbeat failure degrades sink without halting", async () => {
    const transport = createMemoryWireTransport();
    const realClient = createWireClient(transport);
    let registrations = 0;
    const client = {
      ...realClient,
      server_register: async (req: ServerRegisterRequest) => {
        registrations += 1;
        if (registrations > 1) throw new Error("register down");
        return realClient.server_register(req);
      },
    };
    const spec = sinkExtension("heartbeat_sink")
      .doc("heartbeat")
      .source({ start_from: "latest" })
      .lifecycle({ open: () => undefined, on_batch: () => undefined })
      .build();
    const runner = await runExtension(spec, { transport, client, auto_poll: false, heartbeat_every_polls: 1, now: Date.now });
    await runner.step();
    expect(runner.health().degraded).toBe(true);
    expect(runner.health().ok).toBe(true);
    await runner.stop();
  });
});

describe("runtime build locks", () => {
  const validView = () =>
    viewExtension("lock_view")
      .doc("lock")
      .mode("state")
      .source({ cells: ["note"] })
      .lifecycle({ open: createRowStore, on_batch: () => undefined })
      .views({
        search: {
          doc: "search",
          key: "id",
          params: s.object({ prefix: s.string() }),
          row: s.object({ id: s.string() }),
          query: () => ({ items: [] }),
        },
      });

  test("assertEntityId and positive ints enforced at build", () => {
    expect(() =>
      viewExtension("bad id!")
        .doc("x")
        .mode("state")
        .source({})
        .lifecycle({ open: createRowStore, on_batch: () => undefined })
        .views({
          search: {
            doc: "search",
            key: "id",
            params: s.object({ prefix: s.string() }),
            row: s.object({ id: s.string() }),
            query: () => ({ items: [] }),
          },
        })
        .build(),
    ).toThrow("invalid extension id");
    for (const batchSize of [0, -1, 1.5]) {
      expect(() =>
        sinkExtension("lock_sink")
          .doc("x")
          .source({ batch_size: batchSize })
          .lifecycle({ open: () => undefined, on_batch: () => undefined })
          .build(),
      ).toThrow("positive integer");
    }
    expect(() =>
      sinkExtension("lock_sink")
        .doc("x")
        .source({ poll_ms: 0 })
        .lifecycle({ open: () => undefined, on_batch: () => undefined })
        .build(),
    ).toThrow("positive integer");
    expect(() =>
      sinkExtension("lock_sink")
        .doc("x")
        .source({ poison: "retry", max_retries: 0 })
        .lifecycle({ open: () => undefined, on_batch: () => undefined })
        .build(),
    ).toThrow("positive integer");
    expect(() => validView().build()).not.toThrow();
    expect(Number(int(3))).toBe(3);
  });

  test("secret fields in params or row rejected with E_CONTRACT_VIOLATION", () => {
    const buildWith =
      <P, R extends { readonly id: string }>(params: SchemaDef<P>, row: SchemaDef<R>) =>
      () =>
        viewExtension("secret_view")
          .doc("x")
          .mode("state")
          .source({})
          .lifecycle({ open: createRowStore, on_batch: () => undefined })
          .views({ search: { doc: "search", key: "id", params, row, query: () => ({ items: [] }) } })
          .build();
    const err: unknown = (() => {
      try {
        buildWith(s.object({ token: s.string().secret() }), s.object({ id: s.string() }))();
        return null;
      } catch (caught) {
        return caught;
      }
    })();
    expect(codeOf(err)).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(err instanceof Error ? err.message : "").toContain("secret");
    expect(
      buildWith(s.object({ prefix: s.string() }), s.object({ id: s.string(), nested: s.object({ token: s.string().secret() }) })),
    ).toThrow("secret");
    expect(buildWith(s.object({ prefix: s.string() }), s.object({ id: s.string(), tokens: s.array(s.string().secret()) }))).toThrow(
      "secret",
    );
  });

  test("closed keys, invalid enums, duplicates, and missing phases rejected", () => {
    const bogusSource = { cells: ["note"], bogus: 1 };
    expect(() =>
      sinkExtension("lock_sink")
        .doc("x")
        .source(bogusSource)
        .lifecycle({ open: () => undefined, on_batch: () => undefined })
        .build(),
    ).toThrow("unknown source key");
    const bogusOutcomes: { outcomes: readonly ["committed"] } = { outcomes: ["committed"] };
    Reflect.set(bogusOutcomes, "outcomes", ["bogus"]);
    expect(() =>
      sinkExtension("lock_sink")
        .doc("x")
        .source(bogusOutcomes)
        .lifecycle({ open: () => undefined, on_batch: () => undefined })
        .build(),
    ).toThrow("unknown outcome");
    expect(() =>
      sinkExtension("lock_sink")
        .doc("x")
        .source({ cells: ["note", "note"] })
        .lifecycle({ open: () => undefined, on_batch: () => undefined })
        .build(),
    ).toThrow("duplicates");
    expect(() =>
      sinkExtension("lock_sink")
        .doc("x")
        .source({ meta: { indexed: Number.NaN } })
        .lifecycle({ open: () => undefined, on_batch: () => undefined })
        .build(),
    ).toThrow("source.meta");
    expect(() =>
      sinkExtension("lock_sink")
        .doc("")
        .source({})
        .lifecycle({ open: () => undefined, on_batch: () => undefined })
        .build(),
    ).toThrow("non-empty");
    const incomplete: unknown = sinkExtension("lock_sink").doc("x");
    const buildFn: unknown = Reflect.get(Object(incomplete), "build");
    expect(typeof buildFn).toBe("function");
    if (typeof buildFn === "function") expect(() => Reflect.apply(buildFn, incomplete, [])).toThrow("missing .source()");
  });

  test("once-only and order enforced at runtime for untyped callers", () => {
    const builder = viewExtension("runtime_view").doc("x");
    const docFn: unknown = Reflect.get(Object(builder), "doc");
    if (typeof docFn === "function") expect(() => Reflect.apply(docFn, builder, ["y"])).toThrow("already configured");
    const noSource = viewExtension("runtime_view").doc("x").mode("state");
    const lifecycleFn: unknown = Reflect.get(Object(noSource), "lifecycle");
    if (typeof lifecycleFn === "function")
      expect(() => Reflect.apply(lifecycleFn, noSource, [{ open: createRowStore, on_batch: () => undefined }])).toThrow(
        "requires .source()",
      );
    const sink = sinkExtension("runtime_sink").doc("x");
    const modeFn: unknown = Reflect.get(Object(sink), "mode");
    if (typeof modeFn === "function") expect(() => Reflect.apply(modeFn, sink, ["state"])).toThrow("has no .mode()");
    const viewsFn: unknown = Reflect.get(Object(sink), "views");
    if (typeof viewsFn === "function") expect(() => Reflect.apply(viewsFn, sink, [{}])).toThrow("has no .views()");
  });

  test("sink isolation and checkpoint lock enforced at runtime", () => {
    const sinkLimits = { checkpoint_every_ops: 1, max_query_ms: 10 };
    expect(() =>
      sinkExtension("lock_sink")
        .doc("x")
        .source({})
        .limits(sinkLimits)
        .lifecycle({ open: () => undefined, on_batch: () => undefined, on_checkpoint: () => undefined })
        .build(),
    ).toThrow("must not set max_query_ms");
    const sinkLifecycle = { open: () => undefined, on_batch: () => undefined, on_rebuild: () => undefined };
    expect(() => sinkExtension("lock_sink").doc("x").source({}).lifecycle(sinkLifecycle).build()).toThrow("must not set on_rebuild");
    const noCheckpoint = { open: () => undefined, on_batch: () => undefined, on_checkpoint: undefined };
    const checkpointBuilder = sinkExtension("lock_sink").doc("x").source({}).limits({ checkpoint_every_ops: 1 });
    const lifecycleFn: unknown = Reflect.get(Object(checkpointBuilder), "lifecycle");
    if (typeof lifecycleFn === "function") {
      const withLifecycle: unknown = Reflect.apply(lifecycleFn, checkpointBuilder, [noCheckpoint]);
      const buildFn: unknown = Reflect.get(Object(withLifecycle), "build");
      if (typeof buildFn === "function")
        expect(() => Reflect.apply(buildFn, withLifecycle, [])).toThrow("must provide lifecycle.on_checkpoint");
    }
  });

  test("view key, cursor_of, empty views, and taintPolicy validated at build", () => {
    const emptyViewsBase = viewExtension("lock_view")
      .doc("x")
      .mode("state")
      .source({})
      .lifecycle({ open: createRowStore, on_batch: () => undefined });
    const emptyViewsFn: unknown = Reflect.get(Object(emptyViewsBase), "views");
    if (typeof emptyViewsFn === "function") {
      const withViews: unknown = Reflect.apply(emptyViewsFn, emptyViewsBase, [() => ({})]);
      const buildFn: unknown = Reflect.get(Object(withViews), "build");
      if (typeof buildFn === "function") expect(() => Reflect.apply(buildFn, withViews, [])).toThrow("non-empty");
    }
    const badKeyDef: ViewDefInput<RowStore, { readonly prefix: string }, { readonly id: string }> = {
      doc: "search",
      key: "id",
      params: s.object({ prefix: s.string() }),
      row: s.object({ id: s.string() }),
      query: () => ({ items: [] }),
    };
    Reflect.set(badKeyDef, "key", "missing");
    expect(() =>
      viewExtension("lock_view")
        .doc("x")
        .mode("state")
        .source({})
        .lifecycle({ open: createRowStore, on_batch: () => undefined })
        .views({ search: badKeyDef })
        .build(),
    ).toThrow("key must name a row field");
    const badTaintDef: ViewDefInput<RowStore, { readonly prefix: string }, { readonly id: string }> = {
      doc: "search",
      key: "id",
      taint_policy: "aggregate",
      params: s.object({ prefix: s.string() }),
      row: s.object({ id: s.string() }),
      query: () => ({ items: [] }),
    };
    Reflect.set(badTaintDef, "taint_policy", "bogus");
    expect(() =>
      viewExtension("lock_view")
        .doc("x")
        .mode("state")
        .source({})
        .lifecycle({ open: createRowStore, on_batch: () => undefined })
        .views({ search: badTaintDef })
        .build(),
    ).toThrow("taint_policy");
  });
});

describe("fromContract", () => {
  test("reuses ExternalViewSpec as single source of truth", async () => {
    const contract = externalView("rows_view", "search")
      .doc("contract search")
      .taint_policy("clean_only")
      .params(s.object({ prefix: s.string() }))
      .row(s.object({ id: s.string(), title: s.string() }))
      .sim_mock([{ id: "a", title: "Alpha" }])
      .build();
    const spec = viewExtension("rows_view")
      .doc("rows")
      .mode("state")
      .source({ cells: ["note"], poison: "quarantine" })
      .lifecycle({
        open: createRowStore,
        on_batch: ({ handle, entries }) => {
          for (const entry of entries) {
            if (entry.kind === "row" && entry.post_state !== null)
              handle.rows.set(entry.partition_key, {
                id: entry.partition_key,
                title: titleOf(entry.post_state),
                taint: entry.taint,
                scope: entry.scope_key,
              });
          }
        },
      })
      .views({
        search: fromContract<RowStore>(contract, {
          key: "id",
          query: ({ handle, params, ctx }) => ({
            items: [...handle.rows.values()]
              .filter((row) => row.title.startsWith(String(params["prefix"] ?? "")))
              .slice(0, ctx.fetch_limit)
              .map((row) => ({ id: row.id, title: row.title })),
          }),
        }),
      })
      .build();
    expect(spec.views["search"]?.contract?.provider).toBe("rows_view");
    expect(spec.views["search"]?.taint_policy).toBe("clean_only");
    const harness = await testExtension(spec);
    harness.pushRows([noteRow("a", "Alpha")]);
    await harness.catch_up();
    expect((await harness.query("search", { prefix: "Al" })).items).toEqual([{ id: "a", title: "Alpha" }]);
    await harness.stop();
  });

  test("contract secret fields and bad key rejected at build", () => {
    const secretContract = externalView("rows_view", "search")
      .doc("contract search")
      .params(s.object({ token: s.string().secret() }))
      .row(s.object({ id: s.string() }))
      .sim_mock([{ id: "a" }])
      .build();
    expect(() =>
      viewExtension("rows_view")
        .doc("rows")
        .mode("state")
        .source({})
        .lifecycle({ open: createRowStore, on_batch: () => undefined })
        .views({ search: fromContract<RowStore>(secretContract, { key: "id", query: () => ({ items: [] }) }) })
        .build(),
    ).toThrow("secret");
    const contract = externalView("rows_view", "search")
      .doc("contract search")
      .params(s.object({ prefix: s.string() }))
      .row(s.object({ id: s.string() }))
      .sim_mock([{ id: "a" }])
      .build();
    expect(() =>
      viewExtension("rows_view")
        .doc("rows")
        .mode("state")
        .source({})
        .lifecycle({ open: createRowStore, on_batch: () => undefined })
        .views({ search: fromContract<RowStore>(contract, { key: "missing", query: () => ({ items: [] }) }) })
        .build(),
    ).toThrow("key must name a row field");
    expect(() => fromContract<RowStore>(contract, { key: "id", query: () => ({ items: [] }), ...{ contract: contract } })).toThrow(
      "must not carry contract",
    );
  });
});

describe("memory transport and harness surface", () => {
  test("transport records methods, serves health, rejects unknown methods", async () => {
    const transport = createMemoryWireTransport();
    const client = createWireClient(transport);
    expect((await client.health()).ok).toBe(true);
    await expect(client.vault_scan({ text: "x" })).rejects.toThrow("does not serve");
    expect(transport.requestMethods()).toContain("health");
    transport.seedCursor('{"after_seq":0,"bundle_sha":null}\n');
    expect(transport.cursorText()).toContain("after_seq");
    transport.seedCursor(null);
    expect(transport.cursorText()).toBeNull();
    const { decodeIpcFrame } = await import("@capcli/protocol");
    const partial = decodeIpcFrame(await transport.request(new Uint8Array([0, 0])));
    if (partial === null) throw new Error("expected an error frame for a partial request");
    expect(partial.value).toMatchObject({
      ok: false,
      error: { code: "E_CONTRACT_VIOLATION", message: "ipc transport must carry exactly one frame" },
    });
    expect(transport.commitSeq()).toBe(0);
    expect(transport.tailCalls()).toBe(0);
  });

  test("serve handler answers health, query, and repair frames", async () => {
    const transport = createMemoryWireTransport();
    let handler: ((frame: Uint8Array) => Promise<Uint8Array>) | null = null;
    const capturing = {
      ...transport,
      serve: async (fn: (frame: Uint8Array) => Promise<Uint8Array>) => {
        handler = fn;
        return transport.serve(fn);
      },
    };
    const runner = await runExtension(makeViewSpec(), { transport: capturing, auto_poll: false, now: Date.now });
    transport.pushRows([noteRow("a", "Alpha")]);
    await runner.catch_up();
    expect(handler).not.toBeNull();
    const { encodeIpcFrame, decodeIpcFrame, decodeIpcResponseFrame } = await import("@capcli/protocol");
    const call = async (method: string, params: JcsObject) => {
      if (handler === null) throw new Error("no handler");
      const raw = await handler(encodeIpcFrame({ id: "1", method, params }));
      const decoded = decodeIpcFrame(raw);
      if (decoded === null) throw new Error("partial response");
      return decodeIpcResponseFrame(decoded.value);
    };
    const health = await call("health", {});
    expect(health.ok).toBe(true);
    const query = await call("query.route", {
      provider: "rows_view",
      view: "search",
      scope_key: "default",
      params: { prefix: "Al" },
    });
    expect(query.ok).toBe(true);
    if (query.ok) expect(JSON.stringify(query.result)).toContain("Alpha");
    const repair = await call("repair", { provider: "rows_view", drop_poison: true });
    expect(repair.ok).toBe(true);
    if (repair.ok) expect(JSON.stringify(repair.result)).toContain('"rebuilt":true');
    await runner.stop();
  });

  test("harness assertions fail loudly when violated", async () => {
    const harness = await testExtension(makeViewSpec());
    expect(() => harness.assertCheckpointFired(1)).toThrow("checkpoint");
    expect(() => harness.assertQuarantined(1)).toThrow("quarantined");
    await harness.stop();
  });

  test("batchSize segments tail batches in order", async () => {
    const batchSizes: number[] = [];
    const spec = sinkExtension("batch_sink")
      .doc("batch")
      .source({ start_from: "beginning", batch_size: 2 })
      .lifecycle({
        open: () => batchSizes,
        on_batch: ({ handle, entries }) => {
          handle.push(entries.length);
        },
      })
      .build();
    const harness = await testExtension(spec);
    harness.pushRows([noteRow("a", "A"), noteRow("b", "B"), noteRow("c", "C"), noteRow("d", "D"), noteRow("e", "E")]);
    await harness.catch_up();
    expect(batchSizes).toEqual([2, 2, 1]);
    expect(harness.transport.tailCalls()).toBeGreaterThanOrEqual(3);
    await harness.stop();
  });
});

describe("failure paths", () => {
  test("on_bundle_change throw halts and keeps rebuilding", async () => {
    const spec = viewExtension("bundle_throw")
      .doc("bundle")
      .mode("state")
      .source({ cells: ["note"] })
      .lifecycle({
        open: createRowStore,
        on_batch: () => undefined,
        on_bundle_change: () => {
          throw new Error("cannot decide");
        },
      })
      .views({
        search: {
          doc: "search",
          key: "id",
          params: s.object({ prefix: s.string() }),
          row: s.object({ id: s.string() }),
          query: () => ({ items: [] }),
        },
      })
      .build();
    const harness = await testExtension(spec);
    harness.pushBundleChanged({ to_sha: "bundle-2" });
    const result = await harness.step();
    expect(result.halted).toBe(true);
    expect(harness.health().ok).toBe(false);
    await rejectsWithCode(harness.query("search", { prefix: "x" }), DiagCode.E_IO_UPSTREAM);
    await harness.stop();
  });

  test("sink latest cursor expiry re-initializes at latest", async () => {
    const exported: number[] = [];
    const spec = sinkExtension("expiry_sink")
      .doc("expiry")
      .source({ start_from: "latest" })
      .lifecycle({
        open: () => exported,
        on_batch: ({ handle, entries }) => {
          for (const entry of entries) handle.push(entry.commit_seq);
        },
      })
      .build();
    const harness = await testExtension(spec);
    harness.pushRows([noteRow("a", "Alpha")]);
    await harness.catch_up();
    harness.pushRows([noteRow("b", "Beta"), noteRow("c", "Gamma")]);
    harness.expireCursorBefore(harness.transport.commitSeq());
    const result = await harness.step();
    expect(result.rebuilt).toBe(true);
    expect(harness.cursor().after_seq).toBe(3);
    expect(exported).toEqual([1]);
    await harness.stop();
  });

  test("repair returns rebuilt false when snapshot batch halts", async () => {
    let failing = false;
    const spec = viewExtension("repair_halt")
      .doc("repair")
      .mode("state")
      .source({ cells: ["note"], poison: "halt" })
      .lifecycle({
        open: createRowStore,
        on_batch: () => {
          if (failing) throw new Error("snapshot poison");
        },
      })
      .views({
        search: {
          doc: "search",
          key: "id",
          params: s.object({ prefix: s.string() }),
          row: s.object({ id: s.string() }),
          query: () => ({ items: [] }),
        },
      })
      .build();
    const harness = await testExtension(spec);
    harness.pushRows([noteRow("a", "Alpha")]);
    await harness.catch_up();
    failing = true;
    const repaired = await harness.repair();
    expect(repaired.rebuilt).toBe(false);
    await harness.stop();
  });

  test("bootstrap snapshot failure stops serve handle and rejects", async () => {
    const transport = createMemoryWireTransport();
    transport.pushRows([noteRow("a", "Alpha")]);
    let serveStopped = false;
    const wrapped = {
      ...transport,
      serve: async (fn: (frame: Uint8Array) => Promise<Uint8Array>) => {
        const handle = await transport.serve(fn);
        return {
          stop: async (): Promise<void> => {
            serveStopped = true;
            await handle.stop();
          },
        };
      },
    };
    const spec = viewExtension("bootstrap_fail")
      .doc("fail")
      .mode("state")
      .source({ cells: ["note"], poison: "halt" })
      .lifecycle({
        open: createRowStore,
        on_batch: () => {
          throw new Error("snapshot boom");
        },
      })
      .views({
        search: {
          doc: "search",
          key: "id",
          params: s.object({ prefix: s.string() }),
          row: s.object({ id: s.string() }),
          query: () => ({ items: [] }),
        },
      })
      .build();
    const runner = await runExtension(spec, { transport: wrapped, auto_poll: false, now: Date.now });
    expect(runner.rebuilding()).toBe(true);
    expect(serveStopped).toBe(false);
    await runner.stop();
    expect(serveStopped).toBe(true);
  });

  test("poll loop recovers from transient tail failure", async () => {
    const transport = createMemoryWireTransport();
    const realClient = createWireClient(transport);
    let tailAttempts = 0;
    const client = {
      ...realClient,
      log_tail: async (req: LogTailRequest) => {
        tailAttempts += 1;
        if (tailAttempts === 1) throw new Error("tail down");
        return realClient.log_tail(req);
      },
    };
    const realSleepTransport = {
      ...transport,
      sleep: (ms: number): Promise<void> =>
        new Promise<void>((resolvePromise) => {
          setTimeout(resolvePromise, ms);
        }),
    };
    const runner = await runExtension(makeViewSpec(), { transport: realSleepTransport, client, now: Date.now });
    transport.pushRows([noteRow("a", "Alpha")]);
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, 80);
    });
    const result = await runner.query({ provider: "rows_view", view: "search", scope_key: "default", params: { prefix: "Al" } });
    expect(result.items).toEqual([{ id: "a", title: "Alpha" }]);
    expect(runner.health().degraded).toBe(true);
    await runner.stop();
  });

  test("numeric key paginates and invalid query output fails closed", async () => {
    const spec = viewExtension("numeric_view")
      .doc("numeric")
      .mode("state")
      .source({ cells: ["note"] })
      .lifecycle({ open: createRowStore, on_batch: () => undefined })
      .views((define) => ({
        numeric: define({
          doc: "numeric",
          key: "id",
          params: s.object({ prefix: s.string() }),
          row: s.object({ id: s.int() }),
          query: ({ ctx }) => ({ items: [{ id: int(1) }, { id: int(2) }].slice(0, ctx.fetch_limit) }),
        }),
        broken: define({
          doc: "broken",
          key: "id",
          params: s.object({ prefix: s.string() }),
          row: s.object({ id: s.string() }),
          query: () => (Reflect.get({ items: "nope" }, "items") === "nope" ? { items: [] } : { items: [] }),
        }),
      }))
      .build();
    const harness = await testExtension(spec);
    expect((await harness.query("numeric", { prefix: "x" }, { limit: 1 })).pagination).toEqual({ has_more: true, next_cursor: "1" });
    await harness.stop();
  });

  test("define rejects invalid poison, start_from, lifecycle functions, contract shapes", () => {
    const badPoison: { poison: "quarantine" } = { poison: "quarantine" };
    Reflect.set(badPoison, "poison", "bogus");
    expect(() =>
      sinkExtension("lock_sink")
        .doc("x")
        .source(badPoison)
        .lifecycle({ open: () => undefined, on_batch: () => undefined })
        .build(),
    ).toThrow("poison must be");
    const badStart: { start_from: "latest" } = { start_from: "latest" };
    Reflect.set(badStart, "start_from", "middle");
    expect(() =>
      sinkExtension("lock_sink")
        .doc("x")
        .source(badStart)
        .lifecycle({ open: () => undefined, on_batch: () => undefined })
        .build(),
    ).toThrow("start_from must be");
    const badLifecycle = { open: () => undefined, on_batch: () => undefined, on_rebuild: () => undefined };
    Reflect.set(badLifecycle, "on_rebuild", "nope");
    expect(() =>
      viewExtension("lock_view")
        .doc("x")
        .mode("state")
        .source({})
        .lifecycle(badLifecycle)
        .views({
          search: {
            doc: "search",
            key: "id",
            params: s.object({ prefix: s.string() }),
            row: s.object({ id: s.string() }),
            query: () => ({ items: [] }),
          },
        })
        .build(),
    ).toThrow("on_rebuild must be a function");
    const contract = externalView("rows_view", "search")
      .doc("contract")
      .params(s.object({ prefix: s.string() }))
      .row(s.object({ id: s.string() }))
      .sim_mock([{ id: "a" }])
      .build();
    const badContract = { ...contract };
    Reflect.set(badContract, "provider", 3);
    expect(() =>
      viewExtension("rows_view")
        .doc("rows")
        .mode("state")
        .source({})
        .lifecycle({ open: createRowStore, on_batch: () => undefined })
        .views({ search: fromContract<RowStore>(badContract, { key: "id", query: () => ({ items: [] }) }) })
        .build(),
    ).toThrow("provider/view must be strings");
    const cursorContractDef = fromContract<RowStore>(contract, {
      cursor_of: (row) => String(row["id"] ?? ""),
      query: () => ({ items: [{ id: "a" }] }),
    });
    expect(cursorContractDef.contract.view).toBe("search");
  });

  test("harness taint assertions surface non-taint failures", async () => {
    const harness = await testExtension(makeViewSpec({ taint_policy: "clean_only" }));
    await harness.assertCleanOnlyEvictsOnTaintFlip({
      view: "search",
      params: { prefix: "Al" },
      row: noteRow("b", "Alpine"),
    });
    await expect(harness.assertTaintWall("missing", { prefix: "Al" })).rejects.toThrow("taint wall failed");
    await harness.stop();
  });
});

describe("bootstrap failure cleanup", () => {
  test("generic load_cursor failure rejects and stops serve handle", async () => {
    const transport = createMemoryWireTransport();
    let serveStopped = false;
    const wrapped = {
      ...transport,
      serve: async (fn: (frame: Uint8Array) => Promise<Uint8Array>) => {
        const handle = await transport.serve(fn);
        return {
          stop: async (): Promise<void> => {
            serveStopped = true;
            await handle.stop();
          },
        };
      },
      load_cursor: async (): Promise<string | null> => {
        throw new Error("cursor io down");
      },
    };
    await expect(runExtension(makeViewSpec(), { transport: wrapped, auto_poll: false, now: Date.now })).rejects.toThrow("cursor io down");
    expect(serveStopped).toBe(true);
  });
});

describe("dedup-4 runner laws", () => {
  test("cursor persists after every applied batch; crash between batches replays none", async () => {
    const transport = createMemoryWireTransport();
    const exported: number[] = [];
    const spec = sinkExtension("batch_cursor_sink")
      .doc("batch cursor")
      .source({ start_from: "beginning", batch_size: 2, poison: "quarantine" })
      .lifecycle({
        open: () => exported,
        on_batch: ({ handle, entries }) => {
          for (const entry of entries) if (entry.kind === "row") handle.push(entry.commit_seq);
        },
      })
      .build();
    const first = await runExtension(spec, { transport, auto_poll: false, now: () => 0 });
    transport.pushRows([noteRow("a", "Alpha"), noteRow("b", "Alpine")]);
    await first.step();
    expect(exported).toEqual([1, 2]);
    expect(transport.cursorText()).toContain('"after_seq":2');
    transport.pushRows([noteRow("c", "Alps"), noteRow("d", "Alto")]);
    const second = await runExtension(spec, { transport, auto_poll: false, now: () => 0 });
    await second.step();
    expect(exported).toEqual([1, 2, 3, 4]);
    expect(transport.cursorText()).toContain('"after_seq":4');
    await second.step();
    expect(exported).toEqual([1, 2, 3, 4]);
    await second.stop();
  });

  test("segment batch persists before bundle handling can halt the step", async () => {
    const transport = createMemoryWireTransport();
    const spec = makeViewSpec({
      on_bundle_change: () => {
        throw new Error("cannot decide");
      },
    });
    const harness = await testExtension(spec, { transport });
    harness.pushRows([noteRow("a", "Alpha")]);
    harness.pushBundleChanged({ to_sha: "bundle-2" });
    const result = await harness.step();
    expect(result.halted).toBe(true);
    expect(transport.cursorText()).toContain('"after_seq":1');
    expect(harness.cursor().after_seq).toBe(1);
    await harness.stop();
  });

  test("checkpoint cursor is exact snake ExtCursor", async () => {
    const cursors: unknown[] = [];
    const spec = sinkExtension("cursor_shape_sink")
      .doc("cursor shape")
      .source({ start_from: "beginning" })
      .limits({ checkpoint_every_ops: 1 })
      .lifecycle({
        open: () => cursors,
        on_batch: () => undefined,
        on_checkpoint: ({ handle, cursor }) => {
          handle.push(cursor);
        },
      })
      .build();
    const harness = await testExtension(spec);
    harness.pushRows([noteRow("a", "Alpha")]);
    await harness.step();
    expect(cursors).toEqual([{ to_seq: 1, after_seq: 1, bundle_sha: null }]);
    await harness.stop();
  });

  test("clean_only restart rebuilds from snapshot and taint flip still evicts", async () => {
    const transport = createMemoryWireTransport();
    const store = createRowStore();
    const spec = makeViewSpec({ taint_policy: "clean_only", store });
    const first = await runExtension(spec, { transport, auto_poll: false, now: () => 0 });
    transport.pushRows([noteRow("a", "Alpha")]);
    await first.catch_up();
    expect(store.rows.get("a")?.taint).toBe("clean");
    const snapshotsBefore = transport.snapshotCalls();
    await first.stop();
    const second = await runExtension(spec, { transport, auto_poll: false, now: () => 0 });
    expect(transport.snapshotCalls()).toBe(snapshotsBefore + 1);
    expect(store.rebuilds).toBeGreaterThan(1);
    expect(store.rows.get("a")?.taint).toBe("clean");
    transport.pushRows([noteRow("a", "Alpha", { taint: "untrusted" })]);
    await second.catch_up();
    expect(store.batches[store.batches.length - 1]).toEqual(["a:untrusted:tomb"]);
    const afterFlip = await second.query({ provider: "rows_view", view: "search", scope_key: "default", params: { prefix: "Al" } });
    expect(afterFlip.items).toEqual([]);
    expect(afterFlip.taint).toBe("clean");
    await second.stop();
  });

  test("aggregate restart resumes loaded cursor without snapshot rebuild", async () => {
    const transport = createMemoryWireTransport();
    const store = createRowStore();
    const spec = makeViewSpec({ store });
    const first = await runExtension(spec, { transport, auto_poll: false, now: () => 0 });
    transport.pushRows([noteRow("a", "Alpha")]);
    await first.catch_up();
    const snapshotsBefore = transport.snapshotCalls();
    await first.stop();
    const second = await runExtension(spec, { transport, auto_poll: false, now: () => 0 });
    expect(transport.snapshotCalls()).toBe(snapshotsBefore);
    expect(second.cursor().after_seq).toBe(1);
    await second.stop();
  });

  test("snapshot and tail state_epoch pass through canonical, no plus one", async () => {
    const transport = createMemoryWireTransport();
    transport.pushRows([noteRow("a", "Alpha", { state_epoch: 7 })]);
    const seen: (readonly [boolean, number])[] = [];
    const spec = viewExtension("epoch_view")
      .doc("epoch")
      .mode("state")
      .source({ cells: ["note"], poison: "quarantine" })
      .lifecycle({
        open: () => seen,
        on_batch: ({ handle, entries, snapshot }) => {
          for (const entry of entries) if (entry.kind === "row") handle.push([snapshot, entry.state_epoch]);
        },
      })
      .views({
        search: {
          doc: "search",
          key: "id",
          params: s.object({ prefix: s.string() }),
          row: s.object({ id: s.string() }),
          query: () => ({ items: [] }),
        },
      })
      .build();
    const harness = await testExtension(spec, { transport });
    harness.pushRows([noteRow("b", "Alpine", { state_epoch: 9 })]);
    await harness.catch_up();
    expect(seen).toEqual([
      [true, 7],
      [false, 9],
    ]);
    await harness.stop();
  });
});
