import type { ChangefeedRowEntry, JcsObject, ServerHealth } from "@capcli/protocol";
import { deriveServerHealthCore, isJcsObject } from "@capcli/protocol";
import { createIpcSocketTransport, readEnvVar } from "@capcli/runtime";
import { createChangefeedPoller, createIpcFrameCodec, createWireClient, createWireServer } from "@capcli/wire";

interface NodeRec {
  readonly id: string;
  readonly title: string;
  readonly links: readonly string[];
  readonly taint: "clean" | "untrusted";
}

const socketPath = readEnvVar("CAPCLI_CHAN_SOCKET") ?? "";
const token = readEnvVar("CAPCLI_CHAN_TOKEN") ?? "";
const dataDir = readEnvVar("CAPCLI_SERVER_DATA_DIR") ?? "";
const kernelSocket = readEnvVar("CAPCLI_KERNEL_SOCKET") ?? "";

const transport = createIpcSocketTransport({
  codec: createIpcFrameCodec(),
  kernelSocketPath: kernelSocket,
  chanSocketPath: socketPath,
  dataDir,
  token,
});

const graph = new Map<string, Map<string, NodeRec>>();
let highWaterCommitSeq = 0;
let rebuilding = true;
let quarantinedCount = 0;
const waiters = new Set<() => void>();

const notifyWaiters = (): void => {
  for (const wake of waiters) wake();
  waiters.clear();
};

const waitForCommitSeq = async (min_seq: number, timeout_ms: number): Promise<boolean> => {
  if (highWaterCommitSeq >= min_seq) return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiters.delete(check);
      resolve(highWaterCommitSeq >= min_seq);
    }, timeout_ms);
    const check = (): void => {
      if (highWaterCommitSeq < min_seq) return;
      clearTimeout(timer);
      waiters.delete(check);
      resolve(true);
    };
    waiters.add(check);
  });
};

const upsertNode = (entry: ChangefeedRowEntry): void => {
  let bucket = graph.get(entry.scope_key);
  if (!bucket) {
    bucket = new Map();
    graph.set(entry.scope_key, bucket);
  }
  if (entry.deleted_at !== null) {
    bucket.delete(entry.partition_key);
    return;
  }
  if (!isJcsObject(entry.post_state)) throw new Error("invalid_node_state");
  const title = entry.post_state["title"];
  const links = entry.post_state["links"];
  if (typeof title !== "string" || !Array.isArray(links) || !links.every((link) => typeof link === "string"))
    throw new Error("invalid_node_state");
  bucket.set(entry.partition_key, { id: entry.partition_key, title, links, taint: entry.taint });
};

const client = createWireClient(transport);

const applyRow = async (entry: ChangefeedRowEntry): Promise<void> => {
  try {
    upsertNode(entry);
  } catch (err) {
    await client.append_quarantine({
      commit_seq: entry.commit_seq,
      reason: err instanceof Error ? err.message : "bad_row",
      cell_type: entry.cell_type,
      partition_key: entry.partition_key,
      scope_key: entry.scope_key,
    });
    quarantinedCount += 1;
  }
};

const poller = createChangefeedPoller({
  fetch_snapshot: client.log_snapshot,
  fetch_tail: client.log_tail,
  request: { meta_tags: { role: "node" }, mode: "state", outcomes: ["committed"] },
  snapshot_request: { cell_types: ["item"], mode: "state" },
  tail_limit: 128,
  poll_ms: 25,
  sleep: client.sleep,
  handlers: {
    on_snapshot: async (entries, ctx) => {
      rebuilding = true;
      try {
        graph.clear();
        for (const entry of entries) await applyRow(entry);
        highWaterCommitSeq = ctx.to_seq;
        notifyWaiters();
        return true;
      } finally {
        rebuilding = false;
      }
    },
    on_entries: async (entries, ctx) => {
      for (const entry of entries) {
        if (entry.kind === "row") await applyRow(entry);
      }
      highWaterCommitSeq = Math.max(highWaterCommitSeq, ctx.to_seq);
      notifyWaiters();
      return true;
    },
    on_bundle_changed: () => "rebuild",
    on_cursor: async (cursor) => {
      highWaterCommitSeq = Math.max(highWaterCommitSeq, cursor.after_seq);
      notifyWaiters();
      await client.save_cursor_atomic(cursor);
    },
  },
});

const impactQuery = (scope_key: string, root: string, max_depth: number) => {
  const bucket = graph.get(scope_key);
  if (!bucket || !bucket.has(root)) return { items: [] as JcsObject[], taint: "clean" as const };
  const visited = new Set<string>([root]);
  const queue: { id: string; depth: number }[] = [{ id: root, depth: 0 }];
  const items: JcsObject[] = [];
  let aggTaint: "clean" | "untrusted" = "clean";

  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) break;
    const node = bucket.get(cur.id);
    if (!node) continue;
    if (node.taint === "untrusted") aggTaint = "untrusted";
    items.push({ id: node.id, depth: cur.depth, title: node.title });
    if (cur.depth >= max_depth) continue;
    for (const nextId of node.links) {
      if (visited.has(nextId)) continue;
      visited.add(nextId);
      queue.push({ id: nextId, depth: cur.depth + 1 });
    }
  }
  return { items, taint: aggTaint };
};

const health = (): ServerHealth =>
  deriveServerHealthCore(
    { high_water_commit_seq: highWaterCommitSeq, lag_commit_seq: 0, quarantined_count: quarantinedCount },
    { rebuilding, degraded: quarantinedCount > 0 },
  );

await createWireServer(transport, {
  health: async () => health(),
  repair: async () => {
    await poller.bootstrap();
    return { rebuilt: true, high_water_commit_seq: highWaterCommitSeq, quarantined_count: quarantinedCount };
  },
  "query.route": async (req) => {
    if (req.view !== "impact") throw new Error(`unsupported_view:${req.view}`);
    const min_seq = req.min_commit_seq ?? 0;
    const caughtUp = min_seq > 0 ? await waitForCommitSeq(min_seq, 500) : true;
    const root = typeof req.params["root"] === "string" ? req.params["root"] : "";
    const max_depth = typeof req.params["max_depth"] === "number" ? req.params["max_depth"] : 8;
    const { items, taint } = impactQuery(req.scope_key, root, max_depth);
    return {
      items,
      pagination: { has_more: false, next_cursor: null },
      read_epoch: highWaterCommitSeq,
      stale_snapshot: !caughtUp || rebuilding,
      degraded: quarantinedCount > 0,
      quarantined_count: quarantinedCount,
      taint,
    };
  },
});

await client.server_register({ id: "graph", kind: "view", views: ["impact"] });
quarantinedCount = await client.count_quarantine();
await poller.bootstrap();
poller.start();
