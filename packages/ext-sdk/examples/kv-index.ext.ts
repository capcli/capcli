import { type ViewExtensionSpec, isJcsObject, s, viewExtension } from "@capcli/ext-sdk";

interface KvRow {
  readonly id: string;
  readonly title: string;
  readonly taint: "clean" | "untrusted";
}

interface KvStore {
  readonly rows: Map<string, KvRow>;
  cleanOnlyEvicted: number;
}

const createKvStore = (): KvStore => ({ rows: new Map(), cleanOnlyEvicted: 0 });

const compareKvRows = (a: KvRow, b: KvRow): number => {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
};

const kvIndex: ViewExtensionSpec<"kv_index", KvStore> = viewExtension("kv_index")
  .doc("Pure-TS derived KV title index (swap open() for a napi-rs addon in prod)")
  .mode("state")
  .source({
    outcomes: ["committed"],
    cells: ["note"],
    meta: { indexed: true },
    batchSize: 128,
    pollMs: 25,
    poison: "quarantine",
  })
  .limits({
    maxQueryMs: 250,
    maxViewRows: 200,
    checkpointEveryOps: 1_000,
    checkpointEveryMs: 30_000,
  })
  .lifecycle({
    open: createKvStore,
    onBatch: ({ handle, entries }) => {
      for (const entry of entries) {
        if (entry.kind !== "row") continue;
        if (entry.deleted_at !== null || entry.post_state === null) {
          if (handle.rows.delete(entry.partition_key)) handle.cleanOnlyEvicted += 1;
          continue;
        }
        const st = entry.post_state;
        if (isJcsObject(st) && typeof st["title"] === "string") {
          handle.rows.set(entry.partition_key, { id: entry.partition_key, title: st["title"], taint: entry.taint });
        }
      }
    },
    onRebuild: ({ handle }) => {
      handle.rows.clear();
    },
    onBundleChange: ({ change }) => (change.direction === "rollback" ? "rebuild" : "noop"),
    onCheckpoint: () => undefined,
    shutdown: ({ handle }) => {
      handle.rows.clear();
    },
  })
  .views({
    search: {
      doc: "Prefix title search",
      taintPolicy: "aggregate",
      key: "id",
      params: s.object({ prefix: s.string() }),
      row: s.object({ id: s.string(), title: s.string() }),
      query: ({ handle, params, ctx }) => {
        const matched = [...handle.rows.values()]
          .filter((r) => r.title.startsWith(params.prefix) && (ctx.cursor === undefined || r.id > ctx.cursor))
          .sort(compareKvRows)
          .slice(0, ctx.fetchLimit);
        const taint = matched.some((r) => r.taint === "untrusted") ? "untrusted" : "clean";
        return {
          items: matched.map((r) => ({ id: r.id, title: r.title })),
          taint,
        };
      },
    },
  })
  .build();

export default kvIndex;
