import { sinkExtension } from "@capcli/ext-sdk";

interface AuditExporter {
  readonly seen: Set<string>;
}

const createAuditExporter = (): AuditExporter => ({ seen: new Set() });

export default sinkExtension("audit_sink")
  .doc("Forward-only audit sink over committed, denied, and dead-lettered journal entries")
  .source({
    start_from: "latest",
    outcomes: ["committed", "dlq", "denied"],
    batch_size: 128,
    poll_ms: 50,
    poison: "retry",
    max_retries: 5,
  })
  .limits({ checkpoint_every_ops: 1_000 })
  .lifecycle({
    open: createAuditExporter,
    on_batch: ({ handle, entries, idempotency_key }) => {
      if (handle.seen.has(idempotency_key)) return;
      if (entries.length > 0) handle.seen.add(idempotency_key);
    },
    on_checkpoint: ({ handle }) => {
      handle.seen.clear();
    },
    shutdown: ({ handle }) => {
      handle.seen.clear();
    },
  })
  .build();
