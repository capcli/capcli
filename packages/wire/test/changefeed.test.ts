import { describe, expect, test } from "bun:test";
import {
  type ChangefeedBundleChangedEntry,
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  DiagCode,
  type LogSnapshotRequest,
  type LogSnapshotResponse,
  type LogTailResponse,
  createCapcliError,
} from "@capcli/protocol";
import { collectSnapshotPages, createChangefeedPoller, progressingSnapshotCursor } from "../src/index.js";
import type { ChangefeedPollerHandlers, CursorState } from "../src/index.js";

const row = (seq: number, partition = `p${seq}`): ChangefeedRowEntry => ({
  kind: "row",
  commit_seq: seq,
  seq,
  state_epoch: 1,
  schema_ver: 1,
  cell_type: "item",
  partition_key: partition,
  scope_key: "tenant_a",
  taint: "clean",
  deleted_at: null,
  ctx_ts: seq,
  post_state: { seq },
});

const bundleChanged = (seq: number, toSha = "b".repeat(64)): ChangefeedBundleChangedEntry => ({
  kind: "bundle_changed",
  commit_seq: seq,
  from_sha: "a".repeat(64),
  to_sha: toSha,
  direction: "forward",
  schema_hash: "schema-2",
});

const page = (
  entries: readonly ChangefeedRowEntry[],
  snapshotSeq: number,
  bundleSha: string | null,
  hasMore: boolean,
  nextCursor: string | null,
): LogSnapshotResponse => ({
  entries,
  snapshot_commit_seq: snapshotSeq,
  bundle_sha: bundleSha,
  has_more: hasMore,
  next_cursor: nextCursor,
});

describe("collectSnapshotPages", () => {
  test("collects converging pages, honors req limit, reports each page", async () => {
    const requests: LogSnapshotRequest[] = [];
    const seenPages: number[] = [];
    const pages = [page([row(1), row(2)], 10, "a".repeat(64), true, "cursor-2"), page([row(3)], 10, "a".repeat(64), false, null)];
    const snap = await collectSnapshotPages(
      async (req) => {
        requests.push(req);
        const next = pages.shift();
        if (next === undefined) throw new Error("unexpected page fetch");
        return next;
      },
      { mode: "state", cell_types: ["item"], limit: 2 },
      {
        expected_bundle_sha: "a".repeat(64),
        on_page: (_page, index) => {
          seenPages.push(index);
        },
      },
    );
    expect(snap.entries.map((entry) => entry.seq)).toEqual([1, 2, 3]);
    expect(snap.snapshot_commit_seq).toBe(10);
    expect(snap.bundle_sha).toBe("a".repeat(64));
    expect(snap.has_more).toBeUndefined();
    expect(requests.map((req) => req.limit)).toEqual([2, 2]);
    expect(requests[1]?.after_key).toBe("cursor-2");
    expect(seenPages).toEqual([0, 1]);
  });

  test("progressing cursor guard rejects null, empty, and repeated cursors", async () => {
    const seen = new Set<string>();
    expect(progressingSnapshotCursor("c1", seen)).toBe("c1");
    expect(() => progressingSnapshotCursor("c1", seen)).toThrow("progressing next_cursor");
    expect(() => progressingSnapshotCursor(null, seen)).toThrow("progressing next_cursor");
    expect(() => progressingSnapshotCursor("", seen)).toThrow("progressing next_cursor");
    expect(() => progressingSnapshotCursor(undefined, seen)).toThrow("progressing next_cursor");
    let repeatedSeq = 0;
    await expect(
      collectSnapshotPages(
        async () => {
          repeatedSeq += 1;
          return page([row(repeatedSeq)], 10, null, true, "same");
        },
        { mode: "state" },
        { page_limit: 1 },
      ),
    ).rejects.toThrow("progressing next_cursor");
    await expect(collectSnapshotPages(async () => page([row(1)], 10, null, true, null), { mode: "state" })).rejects.toThrow(
      "progressing next_cursor",
    );
    await expect(
      collectSnapshotPages(async () => page([row(1)], 10, null, true, "seed"), { mode: "state", after_key: "seed" }),
    ).rejects.toThrow("progressing next_cursor");
  });

  test("duplicate entries, changed seq or sha, and expected sha mismatch reject", async () => {
    const duplicatePages = [page([row(1)], 10, null, true, "c2"), page([row(1)], 10, null, false, null)];
    await expect(
      collectSnapshotPages(
        async () => {
          const next = duplicatePages.shift();
          if (next === undefined) throw new Error("unexpected fetch");
          return next;
        },
        { mode: "state" },
      ),
    ).rejects.toThrow("duplicate entry");
    const seqPages = [page([row(1)], 10, null, true, "c2"), page([row(2)], 11, null, false, null)];
    await expect(
      collectSnapshotPages(
        async () => {
          const next = seqPages.shift();
          if (next === undefined) throw new Error("unexpected fetch");
          return next;
        },
        { mode: "state" },
      ),
    ).rejects.toThrow("changed between pages");
    const shaPages = [page([row(1)], 10, "a".repeat(64), true, "c2"), page([row(2)], 10, "b".repeat(64), false, null)];
    await expect(
      collectSnapshotPages(
        async () => {
          const next = shaPages.shift();
          if (next === undefined) throw new Error("unexpected fetch");
          return next;
        },
        { mode: "state" },
      ),
    ).rejects.toThrow("changed between pages");
    await expect(
      collectSnapshotPages(
        async () => page([], 10, "b".repeat(64), false, null),
        { mode: "state" },
        { expected_bundle_sha: "a".repeat(64) },
      ),
    ).rejects.toThrow("does not match expected");
  });

  test("page and entry caps, stray cursor, malformed page, and invalid options reject", async () => {
    let cursor = 0;
    await expect(
      collectSnapshotPages(
        async () => {
          cursor += 1;
          return page([row(cursor)], 10, null, true, `c${cursor}`);
        },
        { mode: "state" },
        { max_pages: 3 },
      ),
    ).rejects.toThrow("exceeded 3 pages");
    await expect(
      collectSnapshotPages(async () => page([row(1), row(2)], 10, null, false, null), { mode: "state" }, { max_entries: 1 }),
    ).rejects.toThrow("exceeded 1 entries");
    await expect(collectSnapshotPages(async () => page([], 10, null, false, "stray"), { mode: "state" })).rejects.toThrow(
      "next_cursor without has_more",
    );
    await expect(
      collectSnapshotPages(async () => page([{ ...row(1), commit_seq: -1 }], 10, null, false, null), { mode: "state" }),
    ).rejects.toThrow("commit_seq");
    await expect(collectSnapshotPages(async () => page([], 0, null, false, null), { mode: "state" }, { page_limit: 0 })).rejects.toThrow(
      "page_limit must be an integer",
    );
    await expect(collectSnapshotPages(async () => page([], 0, null, false, null), { mode: "state", after_key: "" })).rejects.toThrow(
      "after_key must be non-empty",
    );
  });
});

interface PollerHarness {
  readonly applied: string[];
  readonly cursors: CursorState[];
  readonly handlers: ChangefeedPollerHandlers;
}

const harness = (overrides: Partial<ChangefeedPollerHandlers> = {}): PollerHarness => {
  const applied: string[] = [];
  const cursors: CursorState[] = [];
  const handlers: ChangefeedPollerHandlers = {
    on_snapshot: (entries, ctx) => {
      applied.push(`snapshot:${ctx.from_seq}->${ctx.to_seq}:${entries.map((entry) => entry.seq).join(",")}`);
      return true;
    },
    on_entries: (entries, ctx) => {
      applied.push(`entries:${ctx.from_seq}->${ctx.to_seq}:${entries.map((entry) => entry.commit_seq).join(",")}`);
      return true;
    },
    on_bundle_changed: (entry) => {
      applied.push(`bundle:${entry.commit_seq}`);
      return "noop";
    },
    on_cursor: (cursor) => {
      cursors.push(cursor);
    },
    ...overrides,
  };
  return { applied, cursors, handlers };
};

const tail = (entries: readonly ChangefeedEntry[], highWater: number): LogTailResponse => ({
  entries,
  high_water_commit_seq: highWater,
});

describe("createChangefeedPoller", () => {
  test("bootstrap fixes the tail barrier, segments at bundle_changed, advances to high water only on a short page", async () => {
    const h = harness();
    const tails = [tail([row(11), bundleChanged(12), row(13)], 20), tail([row(21), row(22)], 22)];
    const poller = createChangefeedPoller({
      fetch_snapshot: async () => page([row(10)], 10, "a".repeat(64), false, null),
      fetch_tail: async (req) => {
        expect(req.after_seq).toBe(h.cursors[h.cursors.length - 1]?.after_seq ?? 10);
        const next = tails.shift();
        if (next === undefined) throw new Error("unexpected tail fetch");
        return next;
      },
      request: { mode: "state", cell_types: ["item"], outcomes: ["committed"] },
      tail_limit: 10,
      handlers: h.handlers,
    });
    const boot = await poller.bootstrap();
    expect(boot).toMatchObject({ entries: 1, after_seq: 10, rebuilt: true, halted: false });
    const first = await poller.poll_once();
    expect(first).toMatchObject({ entries: 2, after_seq: 20, high_water_commit_seq: 20, rebuilt: false });
    expect(h.applied).toEqual(["snapshot:0->10:10", "entries:10->11:11", "bundle:12", "entries:12->13:13"]);
    expect(poller.cursor()).toEqual({ after_seq: 20, bundle_sha: "b".repeat(64) });
    const full = createChangefeedPoller({
      fetch_snapshot: async () => page([], 0, null, false, null),
      fetch_tail: async () => tail([row(1), row(2)], 99),
      request: { mode: "state" },
      tail_limit: 2,
      handlers: harness().handlers,
    });
    expect((await full.poll_once()).after_seq).toBe(2);
  });

  test("bundle rebuild re-bootstraps and skips already-covered tail entries", async () => {
    const h = harness({
      on_bundle_changed: (entry) => {
        h.applied.push(`bundle:${entry.commit_seq}`);
        return "rebuild";
      },
    });
    let snapshots = 0;
    const poller = createChangefeedPoller({
      fetch_snapshot: async () => {
        snapshots += 1;
        return snapshots === 1 ? page([row(5)], 5, "a".repeat(64), false, null) : page([row(8)], 8, "b".repeat(64), false, null);
      },
      fetch_tail: async () => tail([row(6), bundleChanged(7), row(8), row(9)], 9),
      request: { mode: "state" },
      tail_limit: 10,
      handlers: h.handlers,
    });
    await poller.bootstrap();
    const result = await poller.poll_once();
    expect(result).toMatchObject({ entries: 2, after_seq: 9, rebuilt: true, halted: false });
    expect(h.applied).toEqual(["snapshot:0->5:5", "entries:5->6:6", "bundle:7", "snapshot:6->8:8", "entries:8->9:9"]);
    expect(poller.cursor()).toEqual({ after_seq: 9, bundle_sha: "b".repeat(64) });
  });

  test("halt decisions and failed apply never advance past the unapplied segment", async () => {
    const h = harness({ on_entries: () => false });
    const poller = createChangefeedPoller({
      fetch_snapshot: async () => page([], 4, null, false, null),
      fetch_tail: async () => tail([row(5), bundleChanged(6)], 6),
      request: { mode: "state" },
      tail_limit: 10,
      initial_cursor: { after_seq: 4, bundle_sha: null },
      handlers: h.handlers,
    });
    const result = await poller.poll_once();
    expect(result).toMatchObject({ entries: 0, after_seq: 4, halted: true });
    expect(poller.halted()).toBe(true);
    expect((await poller.poll_once()).steps).toBe(0);
    await poller.reset({ after_seq: 4, bundle_sha: null });
    expect(poller.halted()).toBe(false);
    const bundleHalt = createChangefeedPoller({
      fetch_snapshot: async () => page([], 0, null, false, null),
      fetch_tail: async () => tail([bundleChanged(3)], 3),
      request: { mode: "state" },
      tail_limit: 10,
      initial_cursor: { after_seq: 2, bundle_sha: "a".repeat(64) },
      handlers: harness({ on_bundle_changed: () => "halt" }).handlers,
    });
    expect(await bundleHalt.poll_once()).toMatchObject({ after_seq: 2, halted: true });
    const snapshotHalt = createChangefeedPoller({
      fetch_snapshot: async () => page([row(1)], 1, null, false, null),
      fetch_tail: async () => tail([], 0),
      request: { mode: "state" },
      tail_limit: 10,
      handlers: harness({ on_snapshot: () => false }).handlers,
    });
    expect(await snapshotHalt.bootstrap()).toMatchObject({ after_seq: 0, rebuilt: false, halted: true });
  });

  test("cursor expiry rebuilds by default and can halt by handler decision", async () => {
    const h = harness();
    const poller = createChangefeedPoller({
      fetch_snapshot: async () => page([row(30)], 30, "c".repeat(64), false, null),
      fetch_tail: async () => {
        throw createCapcliError({ code: DiagCode.E_CURSOR_EXPIRED, remedy: "expired", culprit: "engine" });
      },
      request: { mode: "state" },
      tail_limit: 10,
      initial_cursor: { after_seq: 3, bundle_sha: null },
      handlers: h.handlers,
    });
    expect(await poller.poll_once()).toMatchObject({ entries: 1, after_seq: 30, rebuilt: true });
    const halting = createChangefeedPoller({
      fetch_snapshot: async () => page([], 0, null, false, null),
      fetch_tail: async () => {
        throw createCapcliError({ code: DiagCode.E_CURSOR_EXPIRED, remedy: "expired", culprit: "engine" });
      },
      request: { mode: "state" },
      tail_limit: 10,
      handlers: harness({ on_cursor_expired: () => "halt" }).handlers,
    });
    expect(await halting.poll_once()).toMatchObject({ halted: true, rebuilt: false });
  });

  test("duplicate-covered entries skip, out-of-order and regressed high water reject", async () => {
    const h = harness();
    const poller = createChangefeedPoller({
      fetch_snapshot: async () => page([], 0, null, false, null),
      fetch_tail: async () => tail([row(4), row(5), row(6)], 6),
      request: { mode: "state" },
      tail_limit: 10,
      initial_cursor: { after_seq: 5, bundle_sha: null },
      handlers: h.handlers,
    });
    expect((await poller.poll_once()).entries).toBe(1);
    expect(h.applied).toEqual(["entries:5->6:6"]);
    const outOfOrder = createChangefeedPoller({
      fetch_snapshot: async () => page([], 0, null, false, null),
      fetch_tail: async () => tail([row(7), row(6)], 7),
      request: { mode: "state" },
      tail_limit: 10,
      initial_cursor: { after_seq: 5, bundle_sha: null },
      handlers: harness().handlers,
    });
    await expect(outOfOrder.poll_once()).rejects.toThrow("out of order");
    const regressed = createChangefeedPoller({
      fetch_snapshot: async () => page([], 0, null, false, null),
      fetch_tail: async () => tail([], 4),
      request: { mode: "state" },
      tail_limit: 10,
      initial_cursor: { after_seq: 5, bundle_sha: null },
      handlers: harness().handlers,
    });
    await expect(regressed.poll_once()).rejects.toThrow("regressed below cursor");
  });

  test("catch_up totals applied entries across full pages until a short page", async () => {
    const tails = [tail([row(1), row(2)], 5), tail([row(3), row(4)], 5), tail([row(5)], 5), tail([], 5)];
    const poller = createChangefeedPoller({
      fetch_snapshot: async () => page([], 0, null, false, null),
      fetch_tail: async () => {
        const next = tails.shift();
        if (next === undefined) throw new Error("unexpected tail fetch");
        return next;
      },
      request: { mode: "state" },
      tail_limit: 2,
      handlers: harness().handlers,
    });
    expect(await poller.catch_up()).toMatchObject({ entries: 5, after_seq: 5, steps: 4, halted: false });
  });

  test("start polls with injected sleep, reports errors, and stop interrupts the sleep", async () => {
    const errors: string[] = [];
    let fetches = 0;
    const poller = createChangefeedPoller({
      fetch_snapshot: async () => page([], 0, null, false, null),
      fetch_tail: async () => {
        fetches += 1;
        if (fetches === 1) throw new Error("upstream down");
        return tail([], 0);
      },
      request: { mode: "state" },
      tail_limit: 10,
      poll_ms: 5,
      sleep: async () => undefined,
      handlers: harness({
        on_error: (err) => {
          errors.push(err instanceof Error ? err.message : String(err));
        },
      }).handlers,
    });
    poller.start();
    for (let i = 0; i < 50 && fetches < 2; i += 1) await Promise.resolve();
    await poller.stop();
    expect(errors).toEqual(["upstream down"]);
    expect(fetches).toBeGreaterThanOrEqual(2);
    const noSleep = createChangefeedPoller({
      fetch_snapshot: async () => page([], 0, null, false, null),
      fetch_tail: async () => tail([], 0),
      request: { mode: "state" },
      tail_limit: 10,
      handlers: harness().handlers,
    });
    expect(() => noSleep.start()).toThrow("injected sleep");
    expect(() =>
      createChangefeedPoller({
        fetch_snapshot: async () => page([], 0, null, false, null),
        fetch_tail: async () => tail([], 0),
        request: { mode: "state" },
        tail_limit: 0,
        handlers: harness().handlers,
      }),
    ).toThrow("log.tail limit");
  });
});
