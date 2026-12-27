import { runExtension, sinkExtension } from "@capcli/ext-sdk";
import { createIpcSocketTransport, readEnvVar } from "@capcli/runtime";

const spec = sinkExtension("audit_sink")
  .doc("Forward-only audit sink over committed, denied, and dead-lettered journal entries")
  .source({ startFrom: "latest", outcomes: ["committed", "dlq", "denied"], batchSize: 128, pollMs: 50, poison: "retry", maxRetries: 5 })
  .limits({ checkpointEveryOps: 1000 })
  .lifecycle({
    open: () => ({ seen: new Set() }),
    onBatch: ({ handle, entries, idempotencyKey }) => {
      if (handle.seen.has(idempotencyKey)) return;
      if (entries.length > 0) handle.seen.add(idempotencyKey);
    },
    onCheckpoint: ({ handle }) => handle.seen.clear(),
    shutdown: ({ handle }) => handle.seen.clear(),
  })
  .build();

await runExtension(spec, {
  now: Date.now,
  transport: createIpcSocketTransport({
    kernelSocketPath: readEnvVar("CAPCLI_KERNEL_SOCKET") ?? "",
    dataDir: readEnvVar("CAPCLI_SERVER_DATA_DIR") ?? "",
    token: readEnvVar("CAPCLI_CHAN_TOKEN") ?? "",
  }),
});
