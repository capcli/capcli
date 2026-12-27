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
    onBatch: ({ handle, entries, idempotencyKey }) => {
      if (handle.seen.has(idempotencyKey)) return;
      if (entries.length > 0) handle.seen.add(idempotencyKey);
    },
    onCheckpoint: ({ handle }) => {
      handle.seen.clear();
    },
    shutdown: ({ handle }) => {
      handle.seen.clear();
    },
  })
  .build();
