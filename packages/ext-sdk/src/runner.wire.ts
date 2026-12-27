import {
  CapcliDomainError,
  type ChangefeedBundleChangedEntry,
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  DiagCode,
  type JcsValue,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairResponse,
  type ServerHealth,
  createCapcliError,
  extractErrCode,
  toJcsValue,
} from "@capcli/protocol";
import { type CursorState, type WireClient, createWireClient, createWireServer } from "@capcli/wire";
import type {
  BatchArg,
  ExtCursor,
  ExtensionRunner,
  ExtensionSpec,
  RebuildReason,
  RunExtensionOptions,
  StepResult,
  ViewExtensionSpec,
} from "./ext.types.js";
import { executeQueryCore, registeredViewKeyCore } from "./query.core.js";

const errorCodeOf = (err: unknown): string | undefined => (err instanceof CapcliDomainError ? err.diagnostic.code : extractErrCode(err));

const errorMessageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const extCursorOf = (cursor: CursorState): ExtCursor => ({
  toSeq: cursor.after_seq,
  after_seq: cursor.after_seq,
  bundle_sha: cursor.bundle_sha,
});

interface RunnerState {
  handle: unknown;
  cursor: CursorState;
  knownHighWater: number;
  rebuilding: boolean;
  degraded: boolean;
  ok: boolean;
  halted: boolean;
  stopped: boolean;
  quarantinedCount: number;
  opsSinceCheckpoint: number;
  lastCheckpointAtMs: number;
  emptyPollsSinceFlush: number;
  seqsSinceFlush: number;
  cursorDirty: boolean;
  pollsSinceHeartbeat: number;
  lastSchemaHash: string | null;
  seenClean: Map<string, ChangefeedRowEntry>;
  waiters: Set<() => void>;
}

export async function runExtension(spec: ExtensionSpec<string, unknown>, options: RunExtensionOptions): Promise<ExtensionRunner> {
  const transport = options.transport;
  const client: WireClient = options.client ?? createWireClient(transport);
  const now = options.now;
  const heartbeatEveryPolls = options.heartbeatEveryPolls ?? 20;
  const cleanOnly = spec.kind === "view" && Object.values(spec.views).some((def) => def.taintPolicy === "clean_only");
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
    emptyPollsSinceFlush: 0,
    seqsSinceFlush: 0,
    cursorDirty: false,
    pollsSinceHeartbeat: 0,
    lastSchemaHash: null,
    seenClean: new Map(),
    waiters: new Set(),
  };
  let serverHandle: { readonly stop: () => Promise<void> } | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let stopResolve: (() => void) | null = null;
  const stopPromise = new Promise<void>((resolvePromise) => {
    stopResolve = resolvePromise;
  });
  let pollLoop: Promise<void> | null = null;
  let stopPromiseCache: Promise<void> | null = null;

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    [queue] = [
      run.then(
        () => undefined,
        () => undefined,
      ),
    ];
    return run;
  };

  const healthStatus = (): ServerHealth["status"] => {
    if (state.rebuilding) return "rebuilding";
    if (!state.ok || state.halted) return "down";
    if (state.degraded) return "degraded";
    return "up";
  };

  const health = (): ServerHealth => ({
    id: spec.id,
    status: healthStatus(),
    ok: state.ok && !state.halted,
    high_water_commit_seq: state.cursor.after_seq,
    lag_commit_seq: Math.max(0, state.knownHighWater - state.cursor.after_seq),
    quarantined_count: state.quarantinedCount,
    degraded: state.degraded,
    rebuilding: state.rebuilding,
  });

  const wakeWaiters = (): void => {
    const waiters = [...state.waiters];
    state.waiters.clear();
    for (const wake of waiters) wake();
  };

  const flushCursor = async (): Promise<void> => {
    await client.saveCursorAtomic(state.cursor);
    state.cursorDirty = false;
    state.emptyPollsSinceFlush = 0;
    state.seqsSinceFlush = 0;
  };

  const seenKeyOf = (entry: ChangefeedRowEntry): string => `${entry.cell_type}\u0000${entry.scope_key}\u0000${entry.partition_key}`;

  const transformEntries = (entries: readonly ChangefeedEntry[]): readonly ChangefeedEntry[] => {
    if (!cleanOnly) return entries;
    const out: ChangefeedEntry[] = [];
    for (const entry of entries) {
      if (entry.kind === "row" && entry.taint === "untrusted" && entry.deleted_at === null && state.seenClean.has(seenKeyOf(entry))) {
        out.push({ ...entry, deleted_at: entry.ctx_ts, post_state: null });
      }
      out.push(entry);
    }
    return out;
  };

  const trackSeenClean = (entries: readonly ChangefeedEntry[]): void => {
    if (!cleanOnly) return;
    for (const entry of entries) {
      if (entry.kind !== "row") continue;
      const key = seenKeyOf(entry);
      if (entry.deleted_at !== null || entry.taint === "untrusted") state.seenClean.delete(key);
      else state.seenClean.set(key, entry);
    }
  };

  const batchArg = (
    entries: readonly ChangefeedEntry[],
    fromSeq: number,
    toSeq: number,
    snapshot: boolean,
  ): BatchArg<unknown, "view" | "sink", string> => ({
    handle: state.handle,
    entries,
    fromSeq,
    toSeq,
    idempotencyKey: `${spec.kind}:${spec.id}:${fromSeq}-${toSeq}`,
    snapshot,
  });

  const maybeCheckpoint = async (force: boolean): Promise<void> => {
    const onCheckpoint = spec.lifecycle.onCheckpoint;
    if (onCheckpoint === undefined) return;
    const opsDue = spec.limits.checkpointEveryOps !== undefined && state.opsSinceCheckpoint >= spec.limits.checkpointEveryOps;
    const msDue =
      spec.limits.checkpointEveryMs !== undefined &&
      state.opsSinceCheckpoint > 0 &&
      now() - state.lastCheckpointAtMs >= spec.limits.checkpointEveryMs;
    if (!force && !opsDue && !msDue) return;
    if (force && state.opsSinceCheckpoint === 0) return;
    const ops = state.opsSinceCheckpoint;
    await onCheckpoint({
      handle: state.handle,
      cursor: extCursorOf(state.cursor),
      ops,
      highWaterCommitSeq: state.cursor.after_seq,
    });
    state.opsSinceCheckpoint = 0;
    state.lastCheckpointAtMs = now();
    await flushCursor();
  };

  const applyBatch = async (entries: readonly ChangefeedEntry[], fromSeq: number, toSeq: number, snapshot: boolean): Promise<boolean> => {
    if (entries.length === 0) return true;
    const transformed = transformEntries(entries);
    try {
      await spec.lifecycle.onBatch(batchArg(transformed, fromSeq, toSeq, snapshot));
    } catch (err) {
      if (spec.source.poison === "retry") {
        const maxRetries = spec.source.maxRetries ?? 0;
        let lastErr: unknown = err;
        for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
          await transport.sleep(Math.min(5_000, 100 * 2 ** (attempt - 1)));
          try {
            await spec.lifecycle.onBatch(batchArg(transformed, fromSeq, toSeq, snapshot));
            trackSeenClean(entries);
            state.opsSinceCheckpoint += entries.length;
            return true;
          } catch (retryErr) {
            lastErr = retryErr;
          }
        }
        state.ok = false;
        state.halted = true;
        state.degraded = true;
        void lastErr;
        return false;
      }
      if (spec.source.poison === "halt") {
        state.ok = false;
        state.halted = true;
        state.degraded = true;
        return false;
      }
      for (const entry of entries) {
        const single = transformEntries([entry]);
        try {
          await spec.lifecycle.onBatch(batchArg(single, entry.commit_seq - 1, entry.commit_seq, snapshot));
          trackSeenClean([entry]);
          state.opsSinceCheckpoint += 1;
        } catch (singleErr) {
          if (entry.kind === "row") {
            await client.appendQuarantine({
              commit_seq: entry.commit_seq,
              reason: errorMessageOf(singleErr),
              cell_type: entry.cell_type,
              partition_key: entry.partition_key,
              scope_key: entry.scope_key,
            });
          } else {
            await client.appendQuarantine({ commit_seq: entry.commit_seq, reason: errorMessageOf(singleErr) });
          }
          state.quarantinedCount += 1;
          state.degraded = true;
          trackSeenClean([entry]);
          state.opsSinceCheckpoint += 1;
        }
      }
      return true;
    }
    trackSeenClean(entries);
    state.opsSinceCheckpoint += entries.length;
    return true;
  };

  const sourceFilter = (): Parameters<WireClient["logSnapshot"]>[0] => ({
    mode: spec.kind === "view" ? spec.mode : "state",
    ...(spec.source.cells.length > 0 ? { cell_types: spec.source.cells } : {}),
    ...(spec.source.scopes.length > 0 ? { scope_keys: spec.source.scopes } : {}),
    ...(spec.source.meta !== undefined ? { meta_tags: spec.source.meta } : {}),
  });

  const snapshotRequest = sourceFilter;

  const rebuildFromSnapshot = async (reason: RebuildReason): Promise<boolean> => {
    state.rebuilding = true;
    await spec.lifecycle.onRebuild?.({ handle: state.handle, reason });
    state.seenClean.clear();
    const snap = await client.logSnapshot(snapshotRequest());
    const fromSeq = state.cursor.after_seq;
    const applied = await applyBatch(snap.entries, fromSeq, snap.snapshot_commit_seq, true);
    if (!applied) return false;
    state.cursor = { after_seq: snap.snapshot_commit_seq, bundle_sha: snap.bundle_sha };
    state.knownHighWater = Math.max(state.knownHighWater, snap.snapshot_commit_seq);
    state.cursorDirty = true;
    await maybeCheckpoint(false);
    await flushCursor();
    state.rebuilding = false;
    state.ok = true;
    wakeWaiters();
    return true;
  };

  const bundleDecision = async (entry: ChangefeedBundleChangedEntry): Promise<"rebuild" | "noop"> => {
    if (spec.lifecycle.onBundleChange !== undefined)
      return spec.lifecycle.onBundleChange({ handle: state.handle, change: entry, cursor: extCursorOf(state.cursor) });
    if (entry.to_sha !== state.cursor.bundle_sha) return "rebuild";
    if (state.lastSchemaHash !== null && entry.schema_hash !== state.lastSchemaHash) return "rebuild";
    return "noop";
  };

  const handleBundleChanged = async (entry: ChangefeedBundleChangedEntry): Promise<"rebuilt" | "noop" | "halted"> => {
    if (spec.kind === "sink") {
      state.cursor = { after_seq: Math.max(state.cursor.after_seq, entry.commit_seq), bundle_sha: entry.to_sha };
      state.lastSchemaHash = entry.schema_hash;
      state.cursorDirty = true;
      return "noop";
    }
    state.rebuilding = true;
    let decision: "rebuild" | "noop";
    try {
      decision = await bundleDecision(entry);
    } catch {
      state.ok = false;
      state.halted = true;
      state.degraded = true;
      return "halted";
    }
    state.lastSchemaHash = entry.schema_hash;
    if (decision === "noop") {
      state.cursor = { after_seq: Math.max(state.cursor.after_seq, entry.commit_seq), bundle_sha: entry.to_sha };
      state.cursorDirty = true;
      state.rebuilding = false;
      wakeWaiters();
      return "noop";
    }
    return (await rebuildFromSnapshot("bundle_changed")) ? "rebuilt" : "halted";
  };

  const tailRequest = (): Parameters<WireClient["logTail"]>[0] => ({
    after_seq: state.cursor.after_seq,
    limit: spec.source.batchSize,
    outcomes: spec.source.outcomes,
    ...sourceFilter(),
  });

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
    afterSeq: state.cursor.after_seq,
    highWaterCommitSeq: state.knownHighWater,
    rebuilt,
    halted: state.halted,
  });

  const stepCursorExpired = async (): Promise<StepResult> => {
    if (spec.kind === "sink" && spec.source.startFrom === "latest") {
      const reg = await client.serverRegister({ id: spec.id, kind: "sink", health: health() });
      state.cursor = { after_seq: reg.commit_seq, bundle_sha: null };
      state.knownHighWater = Math.max(state.knownHighWater, reg.commit_seq);
      await flushCursor();
      return stepResult(0, true);
    }
    const rebuilt = await rebuildFromSnapshot("cursor_expired");
    return stepResult(0, rebuilt);
  };

  const stepEmptyTail = async (tail: Awaited<ReturnType<WireClient["logTail"]>>): Promise<void> => {
    const skipped = Math.max(0, tail.high_water_commit_seq - state.cursor.after_seq);
    if (skipped > 0) {
      state.cursor = { after_seq: tail.high_water_commit_seq, bundle_sha: state.cursor.bundle_sha };
      state.cursorDirty = true;
      state.seqsSinceFlush += skipped;
    }
    state.emptyPollsSinceFlush += 1;
    await maybeCheckpoint(false);
    if (state.cursorDirty && (state.emptyPollsSinceFlush >= 20 || state.seqsSinceFlush >= 1_000)) await flushCursor();
    wakeWaiters();
  };

  interface TailProgress {
    segment: ChangefeedEntry[];
    appliedEntries: number;
    rebuilt: boolean;
  }

  const flushSegment = async (progress: TailProgress): Promise<boolean> => {
    if (progress.segment.length === 0) return true;
    const rows = progress.segment;
    progress.segment = [];
    const last = rows[rows.length - 1];
    if (last === undefined) return true;
    const fromSeq = state.cursor.after_seq;
    const applied = await applyBatch(rows, fromSeq, last.commit_seq, false);
    if (!applied) return false;
    progress.appliedEntries += rows.length;
    state.cursor = { after_seq: Math.max(state.cursor.after_seq, last.commit_seq), bundle_sha: state.cursor.bundle_sha };
    state.cursorDirty = true;
    return true;
  };

  const processTailEntries = async (tail: Awaited<ReturnType<WireClient["logTail"]>>, progress: TailProgress): Promise<void> => {
    for (const entry of tail.entries) {
      if (entry.commit_seq <= state.cursor.after_seq && progress.segment.length === 0) continue;
      if (entry.kind === "bundle_changed") {
        if (!(await flushSegment(progress))) break;
        const bundleResult = await handleBundleChanged(entry);
        if (bundleResult === "halted") break;
        if (bundleResult === "rebuilt") progress.rebuilt = true;
        continue;
      }
      progress.segment.push(entry);
    }
  };

  const finishTailEntries = async (tail: Awaited<ReturnType<WireClient["logTail"]>>): Promise<void> => {
    if (!state.halted && tail.entries.length < spec.source.batchSize && tail.high_water_commit_seq > state.cursor.after_seq) {
      state.cursor = { after_seq: tail.high_water_commit_seq, bundle_sha: state.cursor.bundle_sha };
      state.cursorDirty = true;
    }
    if (!state.halted) {
      await maybeCheckpoint(false);
      if (state.cursorDirty) await flushCursor();
    }
    wakeWaiters();
  };

  const stepTailEntries = async (tail: Awaited<ReturnType<WireClient["logTail"]>>): Promise<StepResult> => {
    const progress: TailProgress = { segment: [], appliedEntries: 0, rebuilt: false };
    await processTailEntries(tail, progress);
    if (!state.halted) await flushSegment(progress);
    await finishTailEntries(tail);
    return stepResult(progress.appliedEntries, progress.rebuilt);
  };

  const stepInner = async (): Promise<StepResult> => {
    if (state.stopped || state.halted) return stepResult(0, false);
    let tail: Awaited<ReturnType<WireClient["logTail"]>>;
    try {
      tail = await client.logTail(tailRequest());
    } catch (err) {
      if (errorCodeOf(err) === DiagCode.E_CURSOR_EXPIRED) return stepCursorExpired();
      throw err;
    }
    state.knownHighWater = Math.max(state.knownHighWater, tail.high_water_commit_seq);
    let result: StepResult;
    if (tail.entries.length === 0) {
      await stepEmptyTail(tail);
      result = stepResult(0, false);
    } else {
      result = await stepTailEntries(tail);
    }
    await heartbeat();
    return result;
  };

  const step = (): Promise<StepResult> => enqueue(stepInner);

  const catchUpInner = async (): Promise<StepResult> => {
    let last: StepResult = {
      entries: 0,
      afterSeq: state.cursor.after_seq,
      highWaterCommitSeq: state.knownHighWater,
      rebuilt: false,
      halted: state.halted,
    };
    for (let i = 0; i < 1_000; i += 1) {
      last = await stepInner();
      if (last.halted || state.stopped) break;
      if (last.entries === 0 && !last.rebuilt) break;
      if (state.cursor.after_seq >= state.knownHighWater && last.entries < spec.source.batchSize) {
        const probe = await stepInner();
        last = probe;
        break;
      }
    }
    return last;
  };

  const query = async (req: QueryRouteRequest): Promise<QueryRouteResult> => {
    if (spec.kind !== "view") {
      throw createCapcliError({
        code: DiagCode.E_SCOPE_DENIED,
        remedy: `sink ${spec.id} serves no views`,
        culprit: "caller",
      });
    }
    const viewSpec: ViewExtensionSpec<string, unknown> = spec;
    let staleSnapshot = false;
    if (!state.rebuilding && req.min_commit_seq !== undefined && state.cursor.after_seq < req.min_commit_seq) {
      const minSeq = req.min_commit_seq;
      let wake: () => void = () => undefined;
      const parked = new Promise<void>((resolvePromise) => {
        wake = (): void => resolvePromise();
        state.waiters.add(wake);
      });
      await Promise.race([parked, transport.sleep(viewSpec.limits.maxQueryMs), stopPromise]);
      state.waiters.delete(wake);
      staleSnapshot = state.cursor.after_seq < minSeq;
    }
    return executeQueryCore(
      viewSpec,
      {
        rebuilding: state.rebuilding,
        highWaterCommitSeq: state.cursor.after_seq,
        degraded: state.degraded,
        quarantinedCount: state.quarantinedCount,
        staleSnapshot,
      },
      state.handle,
      req,
    );
  };

  const repairInner = async (opts: { readonly drop_poison?: boolean | undefined } | undefined): Promise<RepairResponse> => {
    if (opts?.drop_poison === true) {
      if (options.clearQuarantine !== undefined) await options.clearQuarantine();
      state.quarantinedCount = 0;
      state.degraded = false;
    }
    state.halted = false;
    state.ok = true;
    if (spec.kind === "sink") {
      state.cursor = { after_seq: 0, bundle_sha: null };
      state.seenClean.clear();
      await catchUpInner();
    } else {
      const rebuilt = await rebuildFromSnapshot("repair");
      if (!rebuilt) {
        return { rebuilt: false, high_water_commit_seq: state.cursor.after_seq, quarantined_count: state.quarantinedCount };
      }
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
    await enqueue(async (): Promise<void> => {
      await maybeCheckpoint(true);
      if (state.cursorDirty) await flushCursor();
    });
    if (pollLoop !== null) await pollLoop;
    try {
      await spec.lifecycle.shutdown?.({ handle: state.handle });
    } finally {
      if (serverHandle !== null) await serverHandle.stop();
      serverHandle = null;
    }
  };

  const stop = (): Promise<void> => {
    if (stopPromiseCache !== null) return stopPromiseCache;
    const stopping = stopInner();
    [stopPromiseCache] = [stopping];
    return stopping;
  };

  const startViewServer = async (): Promise<void> => {
    if (spec.kind !== "view") return;
    serverHandle = await createWireServer(transport, async (req): Promise<JcsValue> => {
      if (req.method === "health") return toJcsValue({ ...health() });
      if (req.method === "repair") return toJcsValue({ ...(await repair({ drop_poison: req.drop_poison })) });
      const { method: _method, ...queryReq } = req;
      return toJcsValue({ ...(await query(queryReq)) });
    });
  };

  const loadInitialCursor = async (registeredCommitSeq: number): Promise<void> => {
    let loaded: CursorState | null = null;
    let cursorExpired = false;
    try {
      loaded = await client.loadCursor();
    } catch (err) {
      if (errorCodeOf(err) === DiagCode.E_CURSOR_EXPIRED) cursorExpired = true;
      else throw err;
    }
    if (loaded !== null && !cursorExpired) {
      state.cursor = loaded;
      state.rebuilding = false;
      return;
    }
    if (spec.kind === "sink" && spec.source.startFrom === "latest") {
      state.cursor = { after_seq: registeredCommitSeq, bundle_sha: null };
      state.rebuilding = false;
      await flushCursor();
      return;
    }
    const rebuilt = await rebuildFromSnapshot(cursorExpired ? "cursor_expired" : "bootstrap");
    if (!rebuilt && spec.kind === "view") state.rebuilding = true;
  };

  const bootstrap = async (): Promise<void> => {
    state.handle = await spec.lifecycle.open();
    const views = spec.kind === "view" ? spec.viewNames.map((name) => registeredViewKeyCore(spec.id, name)) : undefined;
    const reg = await client.serverRegister({
      id: spec.id,
      kind: spec.kind,
      ...(views !== undefined ? { views } : {}),
      health: health(),
    });
    state.knownHighWater = Math.max(state.knownHighWater, reg.commit_seq);
    try {
      await startViewServer();
      state.quarantinedCount = await client.countQuarantine();
      if (state.quarantinedCount > 0) state.degraded = true;
      await loadInitialCursor(reg.commit_seq);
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
      if (result.entries === 0 && !result.rebuilt) await Promise.race([transport.sleep(spec.source.pollMs), stopPromise]);
    } catch {
      state.degraded = true;
      state.ok = false;
      await Promise.race([transport.sleep(spec.source.pollMs), stopPromise]);
      if (!state.stopped && !state.halted) state.ok = true;
    }
  };

  const startPolling = (): void => {
    if (options.autoPoll === false) return;
    [pollLoop] = [
      (async (): Promise<void> => {
        while (!state.stopped && !state.halted) await pollOnce();
      })(),
    ];
  };

  await bootstrap();
  startPolling();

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
