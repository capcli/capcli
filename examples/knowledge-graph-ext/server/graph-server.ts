/**
 * Polyglot ViewServer peer on raw @capcli/wire (zero @capcli/ext-sdk).
 * Wire is pure: socket/file/timer transport is the runtime single owner
 * (createIpcSocketTransport); env arrives via runtime readEnvVar.
 */
import type { ChangefeedEntry } from "@capcli/protocol";
import { createIpcSocketTransport, readEnvVar } from "@capcli/runtime";
import { createWireClient, createWireServer } from "@capcli/wire";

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
  kernelSocketPath: kernelSocket,
  chanSocketPath: socketPath,
  dataDir,
  token,
});

const graph = new Map<string, Map<string, NodeRec>>();
let highWaterCommitSeq = 0;
let activeBundleSha = "";
let rebuilding = false;
let quarantinedCount = 0;
const waiters = new Set<() => void>();

const notifyWaiters = (): void => {
  for (const wake of waiters) wake();
  waiters.clear();
};

const waitForCommitSeq = async (minSeq: number, timeoutMs: number): Promise<boolean> => {
  if (highWaterCommitSeq >= minSeq) return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiters.delete(check);
      resolve(highWaterCommitSeq >= minSeq);
    }, timeoutMs);
    const check = (): void => {
      if (highWaterCommitSeq < minSeq) return;
      clearTimeout(timer);
      waiters.delete(check);
      resolve(true);
    };
    waiters.add(check);
  });
};

const upsertNode = (scope: string, id: string, deleted: boolean, state: unknown, taint: "clean" | "untrusted"): void => {
  let bucket = graph.get(scope);
  if (!bucket) {
    bucket = new Map();
    graph.set(scope, bucket);
  }
  if (deleted) {
    bucket.delete(id);
    return;
  }
  if (typeof state !== "object" || state === null || Array.isArray(state)) {
    throw new Error("invalid_node_state");
  }
  const title = Reflect.get(state, "title");
  const links = Reflect.get(state, "links");
  if (typeof title !== "string" || !Array.isArray(links) || !links.every((l) => typeof l === "string")) {
    throw new Error("invalid_node_fields");
  }
  bucket.set(id, { id, title, links, taint });
};

const client = createWireClient(transport);

const applyEntry = async (entry: ChangefeedEntry): Promise<void> => {
  if (entry.kind === "bundle_changed") {
    activeBundleSha = entry.to_sha;
    throw new Error("BUNDLE_CHANGED_REBUILD");
  }
  try {
    upsertNode(entry.scope_key, entry.partition_key, entry.deleted_at !== null, entry.post_state, entry.taint);
  } catch (err) {
    await client.appendQuarantine({
      commit_seq: entry.commit_seq,
      reason: err instanceof Error ? err.message : "bad_row",
    });
    quarantinedCount += 1;
  }
};

const bootstrapSnapshot = async (): Promise<void> => {
  rebuilding = true;
  try {
    graph.clear();
    const snap = await client.logSnapshot({ cell_types: ["item"], mode: "state" });
    for (const row of snap.entries) {
      upsertNode(row.scope_key, row.partition_key, false, row.post_state, row.taint);
    }
    highWaterCommitSeq = snap.snapshot_commit_seq;
    activeBundleSha = snap.bundle_sha ?? "";
    await client.saveCursorAtomic({ after_seq: highWaterCommitSeq, bundle_sha: activeBundleSha });
    notifyWaiters();
  } finally {
    rebuilding = false;
  }
};

const tailLoop = async (): Promise<never> => {
  quarantinedCount = await client.countQuarantine();
  const saved = await client.loadCursor();
  if (!saved) {
    await bootstrapSnapshot();
  } else {
    highWaterCommitSeq = saved.after_seq;
    activeBundleSha = saved.bundle_sha;
    // Cursor alone holds no graph state: rebuild the replica, then tail.
    await bootstrapSnapshot();
  }
  for (;;) {
    try {
      const page = await client.logTail({
        after_seq: highWaterCommitSeq,
        limit: 128,
        outcomes: ["committed"],
        meta_tags: { role: "node" },
        mode: "state",
      });
      for (const entry of page.entries) await applyEntry(entry);
      // Always advance to high_water_commit_seq even when 0 entries matched (prevents deadlocks)
      highWaterCommitSeq = page.high_water_commit_seq;
      await client.saveCursorAtomic({ after_seq: highWaterCommitSeq, bundle_sha: activeBundleSha });
      notifyWaiters();
      if (page.entries.length === 0) await client.sleep(25);
    } catch (err) {
      const code = typeof err === "object" && err !== null && "code" in err ? String(Reflect.get(err, "code")) : "";
      const msg = err instanceof Error ? err.message : "";
      if (code === "E_CURSOR_EXPIRED" || msg === "BUNDLE_CHANGED_REBUILD") {
        await bootstrapSnapshot();
        continue;
      }
      await client.sleep(100);
    }
  }
};

const impactQuery = (scope: string, root: string, maxDepth: number) => {
  const bucket = graph.get(scope);
  if (!bucket || !bucket.has(root)) return { items: [], taint: "clean" as const };
  const visited = new Set<string>([root]);
  const queue: { id: string; depth: number }[] = [{ id: root, depth: 0 }];
  const items: { id: string; depth: number; title: string }[] = [];
  let aggTaint: "clean" | "untrusted" = "clean";

  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) break;
    const node = bucket.get(cur.id);
    if (!node) continue;
    // Aggregate taint: touching ANY untrusted node poisons the entire traversal envelope
    if (node.taint === "untrusted") aggTaint = "untrusted";
    items.push({ id: node.id, depth: cur.depth, title: node.title });
    if (cur.depth >= maxDepth) continue;
    for (const nextId of node.links) {
      if (visited.has(nextId)) continue;
      visited.add(nextId);
      queue.push({ id: nextId, depth: cur.depth + 1 });
    }
  }
  return { items, taint: aggTaint };
};

await createWireServer(transport, async (req) => {
  if (req.method === "health") {
    return {
      ok: !rebuilding,
      high_water_commit_seq: highWaterCommitSeq,
      rebuilding,
      degraded: quarantinedCount > 0,
      quarantined_count: quarantinedCount,
    };
  }
  if (req.method === "repair") {
    // quarantine.ndjson is preserved across rebuilds
    await bootstrapSnapshot();
    return { rebuilt: true, high_water_commit_seq: highWaterCommitSeq, quarantined_count: quarantinedCount };
  }
  if (req.method === "query" && req.view === "impact") {
    const minSeq = typeof req.min_commit_seq === "number" ? req.min_commit_seq : 0;
    const caughtUp = minSeq > 0 ? await waitForCommitSeq(minSeq, 500) : true;
    const root = typeof req.params["root"] === "string" ? req.params["root"] : "";
    const maxDepth = typeof req.params["max_depth"] === "number" ? req.params["max_depth"] : 8;
    const { items, taint } = impactQuery(req.scope_key, root, maxDepth);
    // Intentionally omits result_sha256 — capcli surface computes result_sha256 + ViewSig itself
    return {
      items,
      pagination: { has_more: false, next_cursor: null },
      read_epoch: highWaterCommitSeq,
      stale_snapshot: !caughtUp || rebuilding,
      degraded: quarantinedCount > 0,
      quarantined_count: quarantinedCount,
      taint,
    };
  }
  throw new Error(`unsupported_rpc:${req.method}`);
});

await client.serverRegister({ id: "graph", kind: "view", views: ["impact"] });
void tailLoop();
