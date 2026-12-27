import { runExtension, s, viewExtension } from "@capcli/ext-sdk";
import { createIpcSocketTransport, readEnvVar } from "@capcli/runtime";

const stringList = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);

const spec = viewExtension("graph")
  .doc("Transitive outbound graph impact traversal over node cells")
  .mode("state")
  .source({ outcomes: ["committed"], cells: ["node"], meta: { role: "node" }, batchSize: 128, pollMs: 25, poison: "quarantine" })
  .limits({ maxQueryMs: 250, maxViewRows: 200, checkpointEveryOps: 1000, checkpointEveryMs: 30000 })
  .lifecycle({
    open: () => ({ nodes: new Map() }),
    onBatch: ({ handle, entries }) => {
      for (const entry of entries) {
        if (entry.kind !== "row") continue;
        if (entry.deleted_at !== null || entry.post_state === null) {
          handle.nodes.delete(entry.partition_key);
          continue;
        }
        const state = entry.post_state;
        if (typeof state === "object" && state !== null && !Array.isArray(state) && typeof state.title === "string") {
          handle.nodes.set(entry.partition_key, {
            id: entry.partition_key,
            title: state.title,
            links: stringList(state.links),
            taint: entry.taint,
          });
        }
      }
    },
    onRebuild: ({ handle }) => handle.nodes.clear(),
    onBundleChange: ({ change }) => (change.direction === "rollback" ? "rebuild" : "noop"),
    onCheckpoint: () => {},
    shutdown: ({ handle }) => handle.nodes.clear(),
  })
  .views({
    impact: {
      doc: "Transitive outbound graph impact traversal",
      taintPolicy: "aggregate",
      key: "id",
      params: s.object({ root: s.string(), max_depth: s.int().optional() }),
      row: s.object({ id: s.string(), depth: s.number(), title: s.string() }),
      query: ({ handle, params, ctx }) => {
        const maxDepth = params.max_depth ?? 8;
        const seen = new Set();
        const queue = [{ id: params.root, depth: 0 }];
        const items = [];
        let taint = "clean";
        while (queue.length > 0 && items.length < ctx.fetchLimit) {
          const current = queue.shift();
          if (current === undefined || seen.has(current.id)) continue;
          seen.add(current.id);
          const node = handle.nodes.get(current.id);
          if (node === undefined) continue;
          if (node.taint === "untrusted") taint = "untrusted";
          if (ctx.cursor === undefined || node.id > ctx.cursor) items.push({ id: node.id, depth: current.depth, title: node.title });
          if (current.depth >= maxDepth) continue;
          for (const next of node.links) if (!seen.has(next)) queue.push({ id: next, depth: current.depth + 1 });
        }
        return { items, taint };
      },
    },
  })
  .build();

await runExtension(spec, {
  now: Date.now,
  transport: createIpcSocketTransport({
    kernelSocketPath: readEnvVar("CAPCLI_KERNEL_SOCKET") ?? "",
    chanSocketPath: readEnvVar("CAPCLI_CHAN_SOCKET") ?? "",
    dataDir: readEnvVar("CAPCLI_SERVER_DATA_DIR") ?? "",
    token: readEnvVar("CAPCLI_CHAN_TOKEN") ?? "",
  }),
});
