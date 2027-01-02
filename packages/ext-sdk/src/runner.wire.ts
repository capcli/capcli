import {
  type ChangefeedBundleChangedEntry,
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  DiagCode,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairResponse,
  type ServerHealth,
  createCapcliError,
  deriveServerHealthCore,
  errorMessageOfCore,
  isCursorExpiredCore,
  registeredViewKeyCore,
} from "@capcli/protocol";
import {
  type ChangefeedPoller,
  type CursorState,
  type WireClient,
  createChangefeedPoller,
  createSerialQueue,
  createWireClient,
  createWireServer,
} from "@capcli/wire";
import type {
  BatchArg,
  ExtCursor,
  ExtensionRunner,
  ExtensionSpec,
  RebuildReason,
  RunExtensionOptions,
  RunnerState,
  StepResult,
  ViewExtensionSpec,
} from "./ext.types.js";
import { executeQuery } from "./query.wire.js";
const extCursorOf = (cursor: CursorState): ExtCursor => ({
  to_seq: cursor.after_seq,
  after_seq: cursor.after_seq,
  bundle_sha: cursor.bundle_sha,
});
export async function runExtension(spec: ExtensionSpec<string, unknown>, options: RunExtensionOptions): Promise<ExtensionRunner> {
  const transport = options.transport;
  const client: WireClient = options.client ?? createWireClient(transport);
  const now = options.now;
  const heartbeatEveryPolls = options.heartbeat_every_polls ?? 20;
  const cleanOnly = spec.kind === "view" && Object.values(spec.views).some((def) => def.taint_policy === "clean_only");
  const state: RunnerState = {
    handle: undefined,
    cursor: { after_seq: 0, bundle_sha: null },
    knownHighWater: 0,
    rebuilding: spec.kind === "view",
    degraded: false,
    ok: true,
    halted: false,
    stopped: false,
    quarantinedCount: 0,
    opsSinceCheckpoint: 0,
    lastCheckpointAtMs: now(),
    pollsSinceHeartbeat: 0,
    lastSchemaHash: null,
    seenClean: new Set(),
    waiters: new Set(),
    pendingRebuildReason: "bootstrap",
    pendingBundleSchemaHash: undefined,
    rebuildCompletePending: false,
    sinkLatestExpired: false,
    expirySnapshotEntries: 0,
  };
  let serverHandle: { readonly stop: () => Promise<void> } | null = null;
  let poller: ChangefeedPoller | null = null;
  let stopResolve: (() => void) | null = null;
  const stopPromise = new Promise<void>((resolvePromise) => {
    stopResolve = resolvePromise;
  });
  const pollLoops: Promise<void>[] = [];
  let stopSettle: { readonly resolve: () => void; readonly reject: (err: unknown) => void } | null = null;
  const stopDone = new Promise<void>((resolvePromise, rejectPromise) => {
    stopSettle = { resolve: resolvePromise, reject: rejectPromise };
  });
  let stopStarted = false;
  const enqueue = createSerialQueue();
  const health = (): ServerHealth =>
    deriveServerHealthCore(
      {
        id: spec.id,
        high_water_commit_seq: state.cursor.after_seq,
        lag_commit_seq: Math.max(0, state.knownHighWater - state.cursor.after_seq),
        quarantined_count: state.quarantinedCount,
      },
      { rebuilding: state.rebuilding, down: !state.ok || state.halted, degraded: state.degraded, rebuilding_ok: state.ok && !state.halted },
    );
  const wakeWaiters = (): void => {
    for (const wake of state.waiters) wake();
    state.waiters.clear();
  };
  const maybeCheckpoint = async (force: boolean): Promise<void> => {
    const on_checkpoint = spec.lifecycle.on_checkpoint;
    if (on_checkpoint === undefined || state.opsSinceCheckpoint === 0) return;
    const opsDue = spec.limits.checkpoint_every_ops !== undefined && state.opsSinceCheckpoint >= spec.limits.checkpoint_every_ops;
    const msDue = spec.limits.checkpoint_every_ms !== undefined && now() - state.lastCheckpointAtMs >= spec.limits.checkpoint_every_ms;
    if (!force && !opsDue && !msDue) return;
    const ops = state.opsSinceCheckpoint;
    await on_checkpoint({ handle: state.handle, cursor: extCursorOf(state.cursor), ops, high_water_commit_seq: state.cursor.after_seq });
    state.opsSinceCheckpoint = 0;
    state.lastCheckpointAtMs = now();
  };
  const flushCursor = async (): Promise<void> => {
    await maybeCheckpoint(true);
    await client.saveCursorAtomic(state.cursor);
  };
  const completeRebuild = async (): Promise<void> => {
    if (!state.rebuildCompletePending) return;
    state.rebuildCompletePending = false;
    await flushCursor();
    state.rebuilding = false;
    state.degraded = state.quarantinedCount > 0 || state.cursor.after_seq < state.knownHighWater;
    state.ok = true;
    wakeWaiters();
  };
  const seenKeyOf = (entry: ChangefeedRowEntry): string => `${entry.cell_type}\u0000${entry.scope_key}\u0000${entry.partition_key}`;
  const isUntrustedLive = (entry: ChangefeedEntry): entry is ChangefeedRowEntry =>
    entry.kind === "row" && entry.taint === "untrusted" && entry.deleted_at === null;
  const transformEntries = (entries: readonly ChangefeedEntry[]): readonly ChangefeedEntry[] =>
    cleanOnly
      ? entries.flatMap((entry): readonly ChangefeedEntry[] =>
          isUntrustedLive(entry)
            ? state.seenClean.has(seenKeyOf(entry))
              ? [{ ...entry, deleted_at: entry.ctx_ts, post_state: null }]
              : []
            : [entry],
        )
      : entries;
  const trackSeenClean = (entries: readonly ChangefeedEntry[]): void => {
    if (!cleanOnly) return;
    for (const entry of entries) {
      if (entry.kind !== "row") continue;
      const key = seenKeyOf(entry);
      if (entry.deleted_at !== null || entry.taint === "untrusted") state.seenClean.delete(key);
      else state.seenClean.add(key);
    }
  };
  const batchArg = (
    entries: readonly ChangefeedEntry[],
    from_seq: number,
    to_seq: number,
    snapshot: boolean,
  ): BatchArg<unknown, "view" | "sink", string> => ({
    handle: state.handle,
    entries,
    from_seq,
    to_seq,
    idempotency_key: `${spec.kind}:${spec.id}:${from_seq}-${to_seq}`,
    snapshot,
  });
  const hasEviction = (entries: readonly ChangefeedEntry[]): boolean =>
    cleanOnly && entries.some((entry) => isUntrustedLive(entry) && state.seenClean.has(seenKeyOf(entry)));
  const haltForPoison = (entries: readonly ChangefeedEntry[]): false => {
    state.ok = false;
    state.halted = true;
    state.degraded = true;
    if (hasEviction(entries)) state.rebuilding = true;
    return false;
  };
  const markBatchApplied = (entries: readonly ChangefeedEntry[]): void => {
    trackSeenClean(entries);
    state.opsSinceCheckpoint += entries.length;
  };
  const retryBatch = async (batch: {
    readonly entries: readonly ChangefeedEntry[];
    readonly transformed: readonly ChangefeedEntry[];
    readonly from_seq: number;
    readonly to_seq: number;
    readonly snapshot: boolean;
  }): Promise<boolean> => {
    const maxRetries = spec.source.max_retries ?? 0;
    for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
      await transport.sleep(Math.min(5_000, 100 * 2 ** (attempt - 1)));
      try {
        await spec.lifecycle.on_batch(batchArg(batch.transformed, batch.from_seq, batch.to_seq, batch.snapshot));
        markBatchApplied(batch.entries);
        return true;
      } catch (retryErr) {
        void retryErr;
      }
    }
    return haltForPoison(batch.entries);
  };
  const quarantineEntry = async (entry: ChangefeedEntry, singleErr: unknown): Promise<void> => {
    await client.appendQuarantine(
      entry.kind === "row"
        ? {
            commit_seq: entry.commit_seq,
            reason: errorMessageOfCore(singleErr),
            cell_type: entry.cell_type,
            partition_key: entry.partition_key,
            scope_key: entry.scope_key,
          }
        : { commit_seq: entry.commit_seq, reason: errorMessageOfCore(singleErr) },
    );
    state.quarantinedCount += 1;
    state.degraded = true;
  };
  const applyBatchPerEntry = async (entries: readonly ChangefeedEntry[], snapshot: boolean): Promise<boolean> => {
    for (const entry of entries) {
      try {
        await spec.lifecycle.on_batch(batchArg(transformEntries([entry]), entry.commit_seq - 1, entry.commit_seq, snapshot));
      } catch (singleErr) {
        if (hasEviction([entry])) {
          state.rebuilding = true;
          return haltForPoison([]);
        }
        await quarantineEntry(entry, singleErr);
      }
      markBatchApplied([entry]);
    }
    return true;
  };
  const applyBatch = async (entries: readonly ChangefeedEntry[], from_seq: number, to_seq: number, snapshot: boolean): Promise<boolean> => {
    if (entries.length === 0) return true;
    const transformed = transformEntries(entries);
    if (transformed.length === 0) {
      markBatchApplied(entries);
      return true;
    }
    try {
      await spec.lifecycle.on_batch(batchArg(transformed, from_seq, to_seq, snapshot));
    } catch (err) {
      void err;
      if (spec.source.poison === "retry") return retryBatch({ entries, transformed, from_seq, to_seq, snapshot });
      if (spec.source.poison === "halt") return haltForPoison(entries);
      return applyBatchPerEntry(entries, snapshot);
    }
    markBatchApplied(entries);
    return true;
  };
  const sourceFilter = (): {
    readonly mode: "state" | "history";
    readonly cell_types?: readonly string[];
    readonly scope_keys?: readonly string[];
    readonly meta_tags?: typeof spec.source.meta;
  } => ({
    mode: spec.kind === "view" ? spec.mode : "state",
    ...(spec.source.cells.length > 0 ? { cell_types: spec.source.cells } : {}),
    ...(spec.source.scopes.length > 0 ? { scope_keys: spec.source.scopes } : {}),
    ...(spec.source.meta !== undefined ? { meta_tags: spec.source.meta } : {}),
  });
  const bundleDecision = async (entry: ChangefeedBundleChangedEntry, cursor: CursorState): Promise<"rebuild" | "noop"> => {
    const declared =
      spec.lifecycle.on_bundle_change === undefined
        ? "rebuild"
        : await spec.lifecycle.on_bundle_change({ handle: state.handle, change: entry, cursor: extCursorOf(cursor) });
    if (declared !== "rebuild" && declared !== "noop")
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `extension ${spec.id} on_bundle_change must return rebuild or noop`,
        culprit: "caller",
      });
    if (declared === "noop" && entry.schema_hash !== state.lastSchemaHash) return "rebuild";
    if (declared === "noop" && entry.from_sha !== null && cursor.bundle_sha !== null && entry.from_sha !== cursor.bundle_sha)
      return "rebuild";
    return declared;
  };
  const createPoller = (initial_cursor: CursorState): ChangefeedPoller =>
    createChangefeedPoller({
      fetch_snapshot: (req) => client.logSnapshot(req),
      fetch_tail: (req) => client.logTail(req),
      request: { ...sourceFilter(), outcomes: spec.source.outcomes },
      snapshot_request: sourceFilter(),
      tail_limit: spec.source.batch_size,
      initial_cursor,
      poll_ms: spec.source.poll_ms,
      sleep: (ms) => transport.sleep(ms),
      handlers: {
        on_snapshot: async (entries, ctx) => {
          state.rebuilding = true;
          const reason = state.pendingRebuildReason;
          await spec.lifecycle.on_rebuild?.({ handle: state.handle, reason });
          state.seenClean.clear();
          const applied = await applyBatch(entries, ctx.from_seq, ctx.to_seq, true);
          if (!applied) {
            state.rebuilding = true;
            return false;
          }
          if (reason === "cursor_expired") state.expirySnapshotEntries += entries.length;
          state.knownHighWater = Math.max(state.knownHighWater, ctx.to_seq);
          if (state.pendingBundleSchemaHash !== undefined) {
            state.lastSchemaHash = state.pendingBundleSchemaHash;
            state.pendingBundleSchemaHash = undefined;
          }
          state.rebuildCompletePending = true;
          return true;
        },
        on_entries: (entries, ctx) => applyBatch(entries, ctx.from_seq, ctx.to_seq, false),
        on_bundle_changed: async (entry, ctx) => {
          if (spec.kind === "sink") {
            state.lastSchemaHash = entry.schema_hash;
            return "noop";
          }
          state.rebuilding = true;
          let decision: "rebuild" | "noop";
          try {
            decision = await bundleDecision(entry, ctx.cursor);
          } catch {
            state.ok = false;
            state.halted = true;
            state.degraded = true;
            return "halt";
          }
          if (decision === "noop") {
            state.lastSchemaHash = entry.schema_hash;
            state.rebuildCompletePending = true;
            return "noop";
          }
          state.pendingRebuildReason = "bundle_changed";
          state.pendingBundleSchemaHash = entry.schema_hash;
          return "rebuild";
        },
        on_cursor: async (cursor) => {
          state.cursor = cursor;
          state.knownHighWater = Math.max(state.knownHighWater, cursor.after_seq);
          const completing = state.rebuildCompletePending;
          await completeRebuild();
          if (!completing) await flushCursor();
          wakeWaiters();
        },
        on_cursor_expired: () => {
          if (spec.kind === "sink" && spec.source.start_from === "latest") {
            state.sinkLatestExpired = true;
            return "halt";
          }
          state.pendingRebuildReason = "cursor_expired";
          state.rebuilding = true;
          return "rebuild";
        },
      },
    });
  const requirePoller = (): ChangefeedPoller => {
    if (poller === null)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `extension ${spec.id} not bootstrapped`, culprit: "engine" });
    return poller;
  };
  const rebuild = async (reason: RebuildReason): Promise<boolean> => {
    state.pendingRebuildReason = reason;
    state.rebuilding = true;
    state.halted = false;
    const active = requirePoller();
    const result = await active.bootstrap();
    state.cursor = active.cursor();
    await completeRebuild();
    if (result.halted && spec.kind === "view") state.rebuilding = true;
    return result.rebuilt && !result.halted;
  };
  const heartbeat = async (): Promise<void> => {
    if (spec.kind !== "sink") return;
    state.pollsSinceHeartbeat += 1;
    if (state.pollsSinceHeartbeat < heartbeatEveryPolls) return;
    state.pollsSinceHeartbeat = 0;
    try {
      const reg = await client.serverRegister({ id: spec.id, kind: "sink", health: health() });
      state.knownHighWater = Math.max(state.knownHighWater, reg.commit_seq);
    } catch {
      state.degraded = true;
    }
  };
  const stepResult = (entries: number, rebuilt: boolean): StepResult => ({
    entries,
    after_seq: state.cursor.after_seq,
    high_water_commit_seq: state.knownHighWater,
    rebuilt,
    halted: state.halted,
  });
  const handleSinkLatestExpired = async (): Promise<boolean> => {
    if (!state.sinkLatestExpired) return false;
    state.sinkLatestExpired = false;
    const reg = await client.serverRegister({ id: spec.id, kind: "sink", health: health() });
    state.knownHighWater = Math.max(state.knownHighWater, reg.commit_seq);
    const active = requirePoller();
    await active.reset({ after_seq: reg.commit_seq, bundle_sha: null });
    state.cursor = active.cursor();
    state.halted = false;
    await flushCursor();
    return true;
  };
  const syncPoller = async (result: StepResult): Promise<void> => {
    state.cursor = requirePoller().cursor();
    state.knownHighWater = Math.max(state.knownHighWater, result.high_water_commit_seq);
    await completeRebuild();
  };
  const finishPoll = async (entries: number, rebuilt: boolean, halted: boolean): Promise<StepResult> => {
    state.halted = state.halted || halted;
    const adjusted = entries - state.expirySnapshotEntries;
    state.expirySnapshotEntries = 0;
    await maybeCheckpoint(false);
    wakeWaiters();
    await heartbeat();
    return stepResult(adjusted, rebuilt);
  };
  const stepInner = async (): Promise<StepResult> => {
    if (state.stopped || state.halted) return stepResult(0, false);
    const result = await requirePoller().pollOnce();
    await syncPoller(result);
    if (await handleSinkLatestExpired()) return stepResult(0, true);
    return finishPoll(result.entries, result.rebuilt, result.halted);
  };
  const step = (): Promise<StepResult> => enqueue(stepInner);
  const catchUpInner = async (): Promise<StepResult> => {
    if (state.stopped || state.halted) return stepResult(0, false);
    let result = await requirePoller().catchUp();
    await syncPoller(result);
    let entries = result.entries;
    let rebuilt = result.rebuilt;
    if (await handleSinkLatestExpired()) {
      rebuilt = true;
      result = await requirePoller().catchUp();
      await syncPoller(result);
      entries += result.entries;
      rebuilt = rebuilt || result.rebuilt;
    }
    return finishPoll(entries, rebuilt, result.halted);
  };
  const query = async (req: QueryRouteRequest): Promise<QueryRouteResult> => {
    if (spec.kind !== "view")
      throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: `sink ${spec.id} serves no views`, culprit: "caller" });
    const viewSpec: ViewExtensionSpec<string, unknown> = spec;
    let staleSnapshot = false;
    if (!state.rebuilding && req.min_commit_seq !== undefined && state.cursor.after_seq < req.min_commit_seq) {
      const minSeq = req.min_commit_seq;
      let wake: () => void = () => undefined;
      const parked = new Promise<void>((resolvePromise) => {
        wake = (): void => resolvePromise();
        state.waiters.add(wake);
      });
      await Promise.race([parked, transport.sleep(viewSpec.limits.max_query_ms), stopPromise]);
      state.waiters.delete(wake);
      staleSnapshot = state.cursor.after_seq < minSeq;
    }
    return executeQuery(
      viewSpec,
      {
        rebuilding: state.rebuilding,
        high_water_commit_seq: state.cursor.after_seq,
        degraded: state.degraded,
        quarantined_count: state.quarantinedCount,
        stale_snapshot: staleSnapshot,
      },
      state.handle,
      req,
      now,
    );
  };
  const repairInner = async (opts: { readonly drop_poison?: boolean | undefined } | undefined): Promise<RepairResponse> => {
    if (opts?.drop_poison === true) {
      if (options.clear_quarantine !== undefined) await options.clear_quarantine();
      state.quarantinedCount = 0;
      state.degraded = false;
    }
    state.halted = false;
    state.ok = true;
    if (spec.kind === "sink") {
      state.opsSinceCheckpoint = 0;
      state.seenClean.clear();
      await requirePoller().reset({ after_seq: 0, bundle_sha: null });
      state.cursor = requirePoller().cursor();
      await flushCursor();
      await catchUpInner();
    } else {
      const rebuilt = await rebuild("repair");
      if (!rebuilt) return { rebuilt: false, high_water_commit_seq: state.cursor.after_seq, quarantined_count: state.quarantinedCount };
      await catchUpInner();
    }
    return { rebuilt: true, high_water_commit_seq: state.cursor.after_seq, quarantined_count: state.quarantinedCount };
  };
  const repair = (opts?: { readonly drop_poison?: boolean | undefined }): Promise<RepairResponse> => enqueue(() => repairInner(opts));
  const stopInner = async (): Promise<void> => {
    if (state.stopped) return;
    state.stopped = true;
    stopResolve?.();
    wakeWaiters();
    await enqueue(flushCursor);
    for (const loop of pollLoops) await loop;
    if (poller !== null) await poller.stop();
    try {
      await spec.lifecycle.shutdown?.({ handle: state.handle });
    } finally {
      if (serverHandle !== null) await serverHandle.stop();
      serverHandle = null;
    }
  };
  const stop = (): Promise<void> => {
    if (!stopStarted) {
      stopStarted = true;
      void stopInner().then(
        () => stopSettle?.resolve(),
        (err: unknown) => stopSettle?.reject(err),
      );
    }
    return stopDone;
  };
  const bootstrap = async (): Promise<void> => {
    state.handle = await spec.lifecycle.open();
    const views = spec.kind === "view" ? spec.view_names.map((name) => registeredViewKeyCore(spec.id, name)) : undefined;
    const reg = await client.serverRegister({ id: spec.id, kind: spec.kind, ...(views !== undefined ? { views } : {}), health: health() });
    state.knownHighWater = Math.max(state.knownHighWater, reg.commit_seq);
    try {
      if (spec.kind === "view")
        serverHandle = await createWireServer(transport, {
          health: async () => health(),
          repair: async (req) => repair({ drop_poison: req.drop_poison }),
          "query.route": async (req) => query(req),
        });
      state.quarantinedCount = await client.countQuarantine();
      if (state.quarantinedCount > 0) state.degraded = true;
      let loaded: CursorState | null = null;
      let cursorExpired = false;
      try {
        loaded = await client.loadCursor();
      } catch (err) {
        if (isCursorExpiredCore(err)) cursorExpired = true;
        else throw err;
      }
      if (loaded !== null && !cursorExpired) {
        state.cursor = loaded;
        poller = createPoller(loaded);
        if (cleanOnly) await rebuild("bootstrap");
        else state.rebuilding = false;
        return;
      }
      if (spec.kind === "sink" && spec.source.start_from === "latest") {
        state.cursor = { after_seq: reg.commit_seq, bundle_sha: null };
        poller = createPoller(state.cursor);
        state.rebuilding = false;
        await flushCursor();
        return;
      }
      poller = createPoller(state.cursor);
      await rebuild(cursorExpired ? "cursor_expired" : "bootstrap");
    } catch (err) {
      if (serverHandle !== null) await serverHandle.stop();
      serverHandle = null;
      throw err;
    }
  };
  const pollOnce = async (): Promise<void> => {
    try {
      const result = await step();
      state.ok = !result.halted;
      if (result.entries === 0 && !result.rebuilt) await Promise.race([transport.sleep(spec.source.poll_ms), stopPromise]);
    } catch {
      state.degraded = true;
      state.ok = false;
      await Promise.race([transport.sleep(spec.source.poll_ms), stopPromise]);
      if (!state.stopped && !state.halted) state.ok = true;
    }
  };
  await bootstrap();
  if (options.auto_poll !== false)
    pollLoops.push(
      (async (): Promise<void> => {
        while (!state.stopped && !state.halted) await pollOnce();
      })(),
    );
  return Object.freeze({
    id: spec.id,
    kind: spec.kind,
    health,
    cursor: (): CursorState => ({ ...state.cursor }),
    rebuilding: (): boolean => state.rebuilding,
    query,
    repair,
    step,
    catchUp: (): Promise<StepResult> => enqueue(catchUpInner),
    stop,
  });
}
