import { viewExtension } from "@capcli/ext-sdk";
import { isJcsObject } from "@capcli/protocol";
import { s } from "@capcli/sdk";

interface GraphNode {
  readonly id: string;
  readonly title: string;
  readonly links: readonly string[];
  readonly taint: "clean" | "untrusted";
}

interface GraphStore {
  readonly nodes: Map<string, GraphNode>;
}

const createGraphStore = (): GraphStore => ({ nodes: new Map() });

const stringList = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

export default viewExtension("graph")
  .doc("Transitive outbound graph impact traversal over node cells")
  .mode("state")
  .source({
    outcomes: ["committed"],
    cells: ["node"],
    meta: { role: "node" },
    batch_size: 128,
    poll_ms: 25,
    poison: "quarantine",
  })
  .limits({
    max_query_ms: 250,
    max_view_rows: 200,
    checkpoint_every_ops: 1_000,
    checkpoint_every_ms: 30_000,
  })
  .lifecycle({
    open: createGraphStore,
    on_batch: ({ handle, entries }) => {
      for (const entry of entries) {
        if (entry.kind !== "row") continue;
        if (entry.deleted_at !== null || entry.post_state === null) {
          handle.nodes.delete(entry.partition_key);
          continue;
        }
        const state = entry.post_state;
        if (isJcsObject(state) && typeof state["title"] === "string") {
          handle.nodes.set(entry.partition_key, {
            id: entry.partition_key,
            title: state["title"],
            links: stringList(state["links"]),
            taint: entry.taint,
          });
        }
      }
    },
    on_rebuild: ({ handle }) => {
      handle.nodes.clear();
    },
    on_bundle_change: ({ change }) => (change.direction === "rollback" ? "rebuild" : "noop"),
    on_checkpoint: () => {},
    shutdown: ({ handle }) => {
      handle.nodes.clear();
    },
  })
  .views({
    impact: {
      doc: "Transitive outbound graph impact traversal",
      taint_policy: "aggregate",
      key: "id",
      params: s.object({ root: s.string(), max_depth: s.int().optional() }),
      row: s.object({ id: s.string(), depth: s.number(), title: s.string() }),
      query: ({ handle, params, ctx }) => {
        const maxDepth = params.max_depth ?? 8;
        const seen = new Set<string>();
        const queue: { readonly id: string; readonly depth: number }[] = [{ id: params.root, depth: 0 }];
        const items: { readonly id: string; readonly depth: number; readonly title: string }[] = [];
        let taint: "clean" | "untrusted" = "clean";
        while (queue.length > 0 && items.length < ctx.fetch_limit) {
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
