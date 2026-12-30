import { externalView, s } from "@capcli/sdk";
import { type ExtCursor, type ViewDefInput, fromContract, sinkExtension, viewExtension } from "../src/index.js";

interface Store {
  readonly rows: Map<string, string>;
}

const createStore = (): Store => ({ rows: new Map() });

const viewBase = () =>
  viewExtension("proof_view")
    .doc("proof")
    .mode("state")
    .source({ cells: ["note"], poison: "quarantine" })
    .lifecycle({
      open: createStore,
      onBatch: ({ handle, entries }) => {
        handle.rows.set("seen", String(entries.length));
      },
    });

const searchView: ViewDefInput<Store, { readonly prefix: string }, { readonly id: string; readonly title: string }> = {
  doc: "search",
  key: "id",
  params: s.object({ prefix: s.string() }),
  row: s.object({ id: s.string(), title: s.string() }),
  query: ({ handle, params }) => ({
    items: [{ id: params.prefix, title: String(handle.rows.size) }],
  }),
};

const proofOnceOnly = (): void => {
  const afterDoc = viewExtension("once_view").doc("x");
  // @ts-expect-error doc is once-only
  afterDoc.doc("y");
  const afterMode = viewExtension("once_view").doc("x").mode("state");
  // @ts-expect-error mode is once-only
  afterMode.mode("history");
  const afterSource = viewExtension("once_view").doc("x").mode("state").source({});
  // @ts-expect-error source is once-only
  afterSource.source({});
  const afterLimits = viewExtension("once_view").doc("x").mode("state").source({}).limits({ max_query_ms: 10 });
  // @ts-expect-error limits is once-only
  afterLimits.limits({ max_query_ms: 20 });
  const afterLifecycle = viewBase();
  // @ts-expect-error lifecycle is once-only
  afterLifecycle.lifecycle({ open: createStore, onBatch: () => undefined });
  const afterViews = viewBase().views({ search: searchView });
  // @ts-expect-error views is once-only
  afterViews.views({ search: searchView });
  const sinkAfterDoc = sinkExtension("once_sink").doc("x");
  // @ts-expect-error sink doc is once-only
  sinkAfterDoc.doc("y");
  const sinkAfterSource = sinkExtension("once_sink").doc("x").source({});
  // @ts-expect-error sink source is once-only
  sinkAfterSource.source({});
  const sinkAfterLimits = sinkExtension("once_sink").doc("x").source({}).limits({ checkpoint_every_ops: 1 });
  // @ts-expect-error sink limits is once-only
  sinkAfterLimits.limits({ checkpoint_every_ops: 2 });
};

const proofStrictOrder = (): void => {
  const noSource = viewExtension("order_view").doc("x").mode("state");
  // @ts-expect-error lifecycle requires source first
  noSource.lifecycle({ open: createStore, onBatch: () => undefined });
  const noMode = viewExtension("order_view").doc("x").source({});
  // @ts-expect-error lifecycle requires mode first for viewExtension
  noMode.lifecycle({ open: createStore, onBatch: () => undefined });
  const noLifecycle = viewExtension("order_view").doc("x").mode("state").source({});
  // @ts-expect-error views requires lifecycle first so THandle is known
  noLifecycle.views({ search: searchView });
  const sinkNoSource = sinkExtension("order_sink").doc("x");
  // @ts-expect-error sink lifecycle requires source first
  sinkNoSource.lifecycle({ open: createStore, onBatch: () => undefined });
  viewExtension("handle_view")
    .doc("x")
    .mode("state")
    .source({})
    .lifecycle({
      open: createStore,
      onBatch: ({ handle }) => {
        handle.rows.clear();
        // @ts-expect-error THandle infers strictly from lifecycle.open
        handle.missingProp.clear();
      },
    })
    .views({
      search: {
        doc: "search",
        key: "id",
        params: s.object({ prefix: s.string() }),
        row: s.object({ id: s.string() }),
        query: ({ handle, params, ctx }) => ({
          items: [{ id: `${params.prefix}:${handle.rows.size}:${ctx.fetch_limit}` }],
        }),
      },
    })
    .build();
};

const proofCheckpointLock = (): void => {
  viewExtension("checkpoint_view")
    .doc("x")
    .mode("state")
    .source({})
    .limits({ checkpoint_every_ops: 10 })
    // @ts-expect-error checkpointEveryOps makes onCheckpoint required
    .lifecycle({ open: createStore, onBatch: () => undefined });
  viewExtension("checkpoint_view")
    .doc("x")
    .mode("state")
    .source({})
    .limits({ checkpoint_every_ms: 10 })
    // @ts-expect-error checkpointEveryMs makes onCheckpoint required
    .lifecycle({ open: createStore, onBatch: () => undefined });
  sinkExtension("checkpoint_sink")
    .doc("x")
    .source({})
    .limits({ checkpoint_every_ops: 10 })
    // @ts-expect-error sink checkpointEveryOps makes onCheckpoint required
    .lifecycle({ open: createStore, onBatch: () => undefined });
  viewExtension("checkpoint_view")
    .doc("x")
    .mode("state")
    .source({})
    .limits({ max_query_ms: 10 })
    .lifecycle({ open: createStore, onBatch: () => undefined })
    .views({ search: searchView })
    .build();
  const afterLifecycle = viewBase();
  // @ts-expect-error limits after lifecycle would bypass the checkpoint lock
  afterLifecycle.limits({ checkpoint_every_ops: 1 });
};

const proofPoisonLock = (): void => {
  // @ts-expect-error poison retry requires maxRetries
  viewExtension("poison_view").doc("x").mode("state").source({ poison: "retry" });
  // @ts-expect-error poison quarantine forbids maxRetries
  viewExtension("poison_view").doc("x").mode("state").source({ poison: "quarantine", max_retries: 3 });
  // @ts-expect-error poison halt forbids maxRetries
  sinkExtension("poison_sink").doc("x").source({ poison: "halt", max_retries: 3 });
  // @ts-expect-error maxRetries without poison retry is forbidden
  sinkExtension("poison_sink").doc("x").source({ max_retries: 3 });
  sinkExtension("poison_sink")
    .doc("x")
    .source({ poison: "retry", max_retries: 3 })
    .lifecycle({ open: createStore, onBatch: () => undefined })
    .build();
};

const proofSinkIsolation = (): void => {
  const sink = sinkExtension("otel").doc("x");
  // @ts-expect-error sinkExtension has no mode phase
  sink.mode("state");
  // @ts-expect-error view source forbids startFrom; views snapshot on bootstrap
  viewExtension("otel_view").doc("x").mode("state").source({ start_from: "latest" });
  const sinkReady = sinkExtension("otel")
    .doc("x")
    .source({ start_from: "latest", poison: "retry", max_retries: 5 })
    .limits({ checkpoint_every_ops: 1_000 });
  // @ts-expect-error sinkExtension has no views phase
  sinkReady.views({});
  sinkExtension("otel")
    .doc("x")
    .source({})
    // @ts-expect-error sink limits forbid maxQueryMs
    .limits({ max_query_ms: 10 });
  sinkExtension("otel")
    .doc("x")
    .source({})
    // @ts-expect-error sink limits forbid maxViewRows
    .limits({ max_view_rows: 10 });
  sinkExtension("otel")
    .doc("x")
    .source({})
    .lifecycle({
      open: createStore,
      onBatch: ({ idempotency_key }) => {
        const key: `sink:otel:${number}-${number}` = idempotency_key;
        // @ts-expect-error sink idempotency_key is not a view key
        const wrong: `view:otel:${number}-${number}` = idempotency_key;
        void key;
        void wrong;
      },
      // @ts-expect-error sink lifecycle forbids onRebuild
      onRebuild: () => undefined,
    });
  sinkExtension("otel")
    .doc("x")
    .source({})
    .lifecycle({
      open: createStore,
      onBatch: () => undefined,
      // @ts-expect-error sink lifecycle forbids onBundleChange
      onBundleChange: () => "noop",
    });
};

const proofViewCompleteness = (): void => {
  const noDoc = viewExtension("complete_view")
    .mode("state")
    .source({})
    .lifecycle({ open: createStore, onBatch: () => undefined })
    .views({ search: searchView });
  // @ts-expect-error build requires doc
  noDoc.build();
  const noMode = viewExtension("complete_view").doc("x").source({});
  // @ts-expect-error build requires mode and lifecycle and views
  noMode.build();
  const noSource = viewExtension("complete_view").doc("x").mode("state");
  // @ts-expect-error build requires source and lifecycle and views
  noSource.build();
  const noLifecycle = viewExtension("complete_view").doc("x").mode("state").source({});
  // @ts-expect-error build requires lifecycle and views
  noLifecycle.build();
  const noViews = viewBase();
  // @ts-expect-error build requires non-empty views
  noViews.build();
  // @ts-expect-error views must be non-empty
  viewBase().views({});
  const sinkIncomplete = sinkExtension("complete_sink").doc("x").source({});
  // @ts-expect-error sink build requires lifecycle
  sinkIncomplete.build();
  viewBase()
    .views({
      // @ts-expect-error each view requires key or cursorOf
      search: {
        doc: "search",
        params: s.object({ prefix: s.string() }),
        row: s.object({ id: s.string() }),
        query: () => ({ items: [] }),
      },
    })
    .build();
  const badKeyBase = viewBase();
  badKeyBase
    .views({
      // @ts-expect-error key must be a keyof row
      search: {
        doc: "search",
        key: "missing",
        params: s.object({ prefix: s.string() }),
        row: s.object({ id: s.string() }),
        query: () => ({ items: [] }),
      },
    })
    .build();
  viewBase()
    .views({
      search: {
        doc: "search",
        cursorOf: (row) => row.id,
        params: s.object({ prefix: s.string() }),
        row: s.object({ id: s.string() }),
        query: ({ params }) => ({ items: [{ id: params.prefix }] }),
      },
    })
    .build();
};

const proofFromContract = (): void => {
  const spec = externalView("proof_view", "search")
    .doc("search")
    .params(s.object({ prefix: s.string() }))
    .row(s.object({ id: s.string(), title: s.string() }))
    .sim_mock([{ id: "a", title: "Alpha" }])
    .build();
  viewBase()
    .views({
      search: fromContract<Store>(spec, {
        key: "id",
        query: ({ handle, params }) => ({
          items: [{ id: String(params["prefix"] ?? ""), title: String(handle.rows.size) }],
        }),
      }),
    })
    .build();
  // @ts-expect-error fromContract requires key or cursorOf
  fromContract<Store>(spec, { query: () => ({ items: [] }) });
};

const proofExtCursor = (): void => {
  const cursor: ExtCursor = { to_seq: 1, after_seq: 1, bundle_sha: null };
  void cursor.to_seq;
  // @ts-expect-error ExtCursor is snake_case only
  const camel: ExtCursor = { toSeq: 1, after_seq: 1, bundle_sha: null };
  void camel;
};

export const typeProofs: readonly unknown[] = [
  proofOnceOnly,
  proofStrictOrder,
  proofCheckpointLock,
  proofPoisonLock,
  proofSinkIsolation,
  proofViewCompleteness,
  proofFromContract,
  proofExtCursor,
];
