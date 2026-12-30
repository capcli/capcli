import { sinkExtension } from "@capcli/ext-sdk";

interface AuditExporter {
  readonly seen: Set<string>;
}

const createAuditExporter = (): AuditExporter => ({ seen: new Set() });

export default sinkExtension("audit_sink")
  .doc("Forward-only audit sink over committed, denied, and dead-lettered journal entries")
  .source({
    startFrom: "latest",
    outcomes: ["committed", "dlq", "denied"],
    batchSize: 128,
    pollMs: 50,
    poison: "retry",
    maxRetries: 5,
  })
  .limits({ checkpointEveryOps: 1_000 })
  .lifecycle({
    open: createAuditExporter,
    onBatch: ({ handle, entries, idempotency_key }) => {
      if (handle.seen.has(idempotency_key)) return;
      if (entries.length > 0) handle.seen.add(idempotency_key);
    },
    onCheckpoint: ({ handle }) => {
      handle.seen.clear();
    },
    shutdown: ({ handle }) => {
      handle.seen.clear();
    },
  })
  .build();
