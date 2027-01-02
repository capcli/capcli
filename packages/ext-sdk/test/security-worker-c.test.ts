import { describe, expect, test } from "bun:test";
import { DiagCode } from "@capcli/protocol";
import { s } from "@capcli/sdk";
import { runExtension, sinkExtension, viewExtension } from "../src/index.js";
import { createMemoryWireTransport, testExtension } from "../src/test.js";

const codeOf = (err: unknown): string | undefined => {
  if (typeof err !== "object" || err === null) return undefined;
  const diagnostic: unknown = Reflect.get(err, "diagnostic");
  if (typeof diagnostic !== "object" || diagnostic === null) return undefined;
  const code: unknown = Reflect.get(diagnostic, "code");
  return typeof code === "string" ? code : undefined;
};

describe("worker c ext-sdk regressions", () => {
  test("P1-10 declared clean cannot override untrusted item taint and toString view is unknown", async () => {
    const spec = viewExtension("taint_view")
      .doc("taint")
      .mode("state")
      .source({ cells: ["note"], poison: "quarantine" })
      .lifecycle({ open: () => null, on_batch: () => undefined })
      .views({
        search: {
          doc: "search",
          key: "id",
          params: s.object({}),
          row: s.object({ id: s.string(), taint: s.string() }),
          query: () => ({ items: [{ id: "a", taint: "untrusted" }], taint: "clean" as const }),
        },
      })
      .build();
    const harness = await testExtension(spec);
    try {
      const result = await harness.query("search", {});
      expect(result.taint).toBe("untrusted");
      let code = "";
      try {
        await harness.runner().query({ provider: "taint_view", view: "toString", scope_key: "default", params: {} });
      } catch (err) {
        code = codeOf(err) ?? "";
      }
      expect(code).toBe(DiagCode.E_SCOPE_DENIED);
    } finally {
      await harness.stop();
    }
  });

  test("P1-10 maxQueryMs rejects query exceeding elapsed budget", async () => {
    let clock = 0;
    const spec = viewExtension("slow_view")
      .doc("slow")
      .mode("state")
      .source({ cells: ["note"], poison: "quarantine" })
      .limits({ max_query_ms: 10 })
      .lifecycle({ open: () => null, on_batch: () => undefined })
      .views({
        search: {
          doc: "search",
          key: "id",
          params: s.object({}),
          row: s.object({ id: s.string() }),
          query: () => {
            clock += 11;
            return { items: [{ id: "a" }] };
          },
        },
      })
      .build();
    const harness = await testExtension(spec, { now: () => clock });
    try {
      let code = "";
      try {
        await harness.query("search", {});
      } catch (err) {
        code = codeOf(err) ?? "";
      }
      expect(code).toBe(DiagCode.E_WORKER_TIMEOUT);
    } finally {
      await harness.stop();
    }
  });

  test("P1-9 quarantined clean eviction halts and query refuses stale clean row", async () => {
    const rows = new Map<string, string>();
    const spec = viewExtension("clean_view")
      .doc("clean")
      .mode("state")
      .source({ cells: ["note"], poison: "quarantine" })
      .lifecycle({
        open: () => rows,
        on_batch: ({ handle, entries }) => {
          for (const entry of entries) {
            if (entry.kind !== "row") continue;
            if (entry.deleted_at !== null || entry.post_state === null) handle.delete(entry.partition_key);
            else handle.set(entry.partition_key, entry.taint);
          }
        },
      })
      .views({
        search: {
          doc: "search",
          taint_policy: "clean_only",
          key: "id",
          params: s.object({}),
          row: s.object({ id: s.string() }),
          query: ({ handle }) => ({ items: [...handle.keys()].map((id) => ({ id })), taint: "clean" as const }),
        },
      })
      .build();
    const harness = await testExtension(spec);
    try {
      harness.pushRows([{ cell_type: "note", partition_key: "a", post_state: { title: "Alpha" } }]);
      await harness.catch_up();
      expect((await harness.query("search", {})).items).toEqual([{ id: "a" }]);
      harness.pushPoison({ cell_type: "note", partition_key: "a", taint: "untrusted", post_state: { title: "Alpha" } });
      const result = await harness.catch_up();
      expect(result.halted).toBe(true);
      expect(harness.health().rebuilding).toBe(true);
      expect(harness.transport.quarantineLines()).toEqual([]);
      let code = "";
      try {
        await harness.query("search", {});
      } catch (err) {
        code = codeOf(err) ?? "";
      }
      expect(code).toBe(DiagCode.E_IO_UPSTREAM);
    } finally {
      await harness.stop();
    }
  });

  test("P1-11 checkpoint runs before cursor persistence", async () => {
    const transport = createMemoryWireTransport();
    const cursorAtCheckpoint: (string | null)[] = [];
    const spec = sinkExtension("checkpoint_sink")
      .doc("checkpoint")
      .source({ start_from: "beginning", poison: "quarantine" })
      .limits({ checkpoint_every_ops: 100 })
      .lifecycle({
        open: () => null,
        on_batch: () => undefined,
        on_checkpoint: () => {
          cursorAtCheckpoint.push(transport.cursorText());
        },
      })
      .build();
    const runner = await runExtension(spec, { transport, auto_poll: false, now: () => 0 });
    try {
      transport.pushRows([{ cell_type: "note", partition_key: "a", post_state: { title: "Alpha" } }]);
      await runner.step();
      expect(cursorAtCheckpoint).toHaveLength(1);
      expect(cursorAtCheckpoint[0]).not.toContain('"after_seq":1');
      expect(transport.cursorText()).toContain('"after_seq":1');
    } finally {
      await runner.stop();
    }
  });

  test("P2 bundle noop with stale from_sha rebuilds instead of serving stale snapshot", async () => {
    const transport = createMemoryWireTransport();
    const spec = viewExtension("bundle_view")
      .doc("bundle")
      .mode("state")
      .source({ cells: ["note"], poison: "quarantine" })
      .lifecycle({
        open: () => null,
        on_batch: () => undefined,
        on_bundle_change: () => "noop" as const,
      })
      .views({
        search: {
          doc: "search",
          key: "id",
          params: s.object({}),
          row: s.object({ id: s.string() }),
          query: () => ({ items: [] }),
        },
      })
      .build();
    const runner = await runExtension(spec, { transport, auto_poll: false, now: () => 0 });
    try {
      transport.pushBundleChanged({ to_sha: "bundle-2", schema_hash: "schema-1" });
      await runner.step();
      const snapshotsAfterFirst = transport.snapshotCalls();
      transport.pushBundleChanged({ from_sha: "bundle-stale", to_sha: "bundle-3", schema_hash: "schema-1" });
      await runner.step();
      expect(transport.snapshotCalls()).toBe(snapshotsAfterFirst + 1);
    } finally {
      await runner.stop();
    }
  });
});
