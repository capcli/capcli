import {
  type CapcliDomainError,
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  DiagCode,
  type LogSnapshotRequest,
  type LogSnapshotResponse,
  type LogTailRequest,
  type LogTailResponse,
  canonicalizeJcs,
  contractError,
  createCapcliError,
  decodeIpcResponse,
  isCursorExpiredCore,
  toJcsValue,
} from "@capcli/protocol";
import type {
  ChangefeedPollResult,
  ChangefeedPoller,
  ChangefeedPollerOptions,
  CursorState,
  SerialQueue,
  SnapshotPageFetcher,
  SnapshotPullOptions,
} from "./wire.types.js";

const DEFAULT_PAGE_LIMIT = 1_000;
const DEFAULT_MAX_PAGES = 10_000;
const DEFAULT_MAX_ENTRIES = 1_000_000;
const MAX_PAGE_LIMIT = 10_000;
const MAX_TAIL_LIMIT = 10_000;
const DEFAULT_POLL_MS = 250;
const MAX_POLL_MS = 86_400_000;
const DEFAULT_MAX_STEPS = 1_000;

export function createSerialQueue(): SerialQueue {
  let queue: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    [queue] = [
      run.then(
        () => undefined,
        () => undefined,
      ),
    ];
    return run;
  };
}

const cursorExpired = (remedy: string): CapcliDomainError =>
  createCapcliError({ code: DiagCode.E_CURSOR_EXPIRED, remedy, culprit: "engine" });

const intOption = (value: number, name: string, min: number, max: number): number => {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw contractError(`${name} must be an integer ${min}..${max}, got ${JSON.stringify(value)}`);
  return value;
};

export function progressingSnapshotCursor(next: string | null | undefined, seenCursors: Set<string>): string {
  if (next === undefined || next === null || next.length === 0 || seenCursors.has(next))
    throw cursorExpired("log.snapshot has_more without a progressing next_cursor");
  seenCursors.add(next);
  return next;
}

const entryKeyOf = (entry: ChangefeedRowEntry): string =>
  canonicalizeJcs([entry.cell_type, entry.scope_key, entry.partition_key, entry.commit_seq, entry.seq]);

export async function collectSnapshotPages(
  fetchPage: SnapshotPageFetcher,
  req: LogSnapshotRequest,
  options: SnapshotPullOptions = {},
): Promise<LogSnapshotResponse> {
  if (typeof fetchPage !== "function") throw contractError("log.snapshot page fetcher must be a function");
  const pageLimit = intOption(options.page_limit ?? req.limit ?? DEFAULT_PAGE_LIMIT, "log.snapshot page_limit", 1, MAX_PAGE_LIMIT);
  const maxPages = intOption(options.max_pages ?? DEFAULT_MAX_PAGES, "log.snapshot max_pages", 1, Number.MAX_SAFE_INTEGER);
  const maxEntries = intOption(options.max_entries ?? DEFAULT_MAX_ENTRIES, "log.snapshot max_entries", 0, Number.MAX_SAFE_INTEGER);
  const entries: ChangefeedRowEntry[] = [];
  const seenCursors = new Set<string>();
  const seenEntries = new Set<string>();
  let afterKey = req.after_key;
  if (afterKey !== undefined) {
    if (afterKey.length === 0) throw contractError("log.snapshot after_key must be non-empty");
    seenCursors.add(afterKey);
  }
  let first: LogSnapshotResponse | undefined;
  for (let pageIndex = 0; ; pageIndex += 1) {
    if (pageIndex >= maxPages) throw cursorExpired(`log.snapshot exceeded ${maxPages} pages`);
    const rawPage = await fetchPage({
      ...req,
      limit: pageLimit,
      ...(afterKey !== undefined ? { after_key: afterKey } : {}),
    });
    const page = decodeIpcResponse("log.snapshot", toJcsValue(rawPage));
    if (options.expected_bundle_sha !== undefined && page.bundle_sha !== options.expected_bundle_sha)
      throw cursorExpired(
        `log.snapshot bundle_sha ${page.bundle_sha ?? "null"} does not match expected ${options.expected_bundle_sha ?? "null"}; re-bootstrap`,
      );
    if (first === undefined) first = page;
    else if (page.snapshot_commit_seq !== first.snapshot_commit_seq || page.bundle_sha !== first.bundle_sha)
      throw cursorExpired("log.snapshot bundle or commit_seq changed between pages; re-bootstrap");
    if (entries.length + page.entries.length > maxEntries) throw cursorExpired(`log.snapshot exceeded ${maxEntries} entries`);
    for (const entry of page.entries) {
      const key = entryKeyOf(entry);
      if (seenEntries.has(key))
        throw cursorExpired(
          `log.snapshot duplicate entry ${entry.cell_type}/${entry.scope_key}/${entry.partition_key} seq ${entry.seq}; re-bootstrap`,
        );
      seenEntries.add(key);
      entries.push(entry);
    }
    if (options.on_page !== undefined) await options.on_page(page, pageIndex);
    if (page.has_more !== true) {
      if (page.next_cursor !== undefined && page.next_cursor !== null && page.next_cursor.length > 0)
        throw cursorExpired("log.snapshot next_cursor without has_more; re-bootstrap");
      return Object.freeze({
        entries: Object.freeze(entries),
        snapshot_commit_seq: page.snapshot_commit_seq,
        bundle_sha: page.bundle_sha,
      });
    }
    afterKey = progressingSnapshotCursor(page.next_cursor, seenCursors);
  }
}

const assertCursorState = (cursor: CursorState, name: string): CursorState => {
  if (!Number.isSafeInteger(cursor.after_seq) || cursor.after_seq < 0)
    throw contractError(`${name} after_seq must be a non-negative integer`);
  if (cursor.bundle_sha !== null && (typeof cursor.bundle_sha !== "string" || cursor.bundle_sha.length === 0))
    throw contractError(`${name} bundle_sha must be a non-empty string or null`);
  return Object.freeze({ after_seq: cursor.after_seq, bundle_sha: cursor.bundle_sha });
};

interface PollerState {
  cursor: CursorState;
  highWater: number;
  halted: boolean;
  stopped: boolean;
  running: boolean;
}

export function createChangefeedPoller(options: ChangefeedPollerOptions): ChangefeedPoller {
  if (typeof options.fetch_snapshot !== "function") throw contractError("changefeed fetch_snapshot must be a function");
  if (typeof options.fetch_tail !== "function") throw contractError("changefeed fetch_tail must be a function");
  if (typeof options.handlers?.on_snapshot !== "function") throw contractError("changefeed handlers.on_snapshot must be a function");
  if (typeof options.handlers?.on_entries !== "function") throw contractError("changefeed handlers.on_entries must be a function");
  if (typeof options.handlers?.on_bundle_changed !== "function")
    throw contractError("changefeed handlers.on_bundle_changed must be a function");
  const tailLimit = intOption(options.tail_limit, "log.tail limit", 1, MAX_TAIL_LIMIT);
  const pollMs = intOption(options.poll_ms ?? DEFAULT_POLL_MS, "changefeed poll_ms", 0, MAX_POLL_MS);
  const initial = assertCursorState(options.initial_cursor ?? { after_seq: 0, bundle_sha: null }, "changefeed initial_cursor");
  const state: PollerState = { cursor: initial, highWater: initial.after_seq, halted: false, stopped: false, running: false };
  let loop: Promise<void> | null = null;
  let wakeStop: (() => void) | null = null;
  let stopSignal: Promise<void> = new Promise((resolvePromise) => {
    wakeStop = resolvePromise;
  });

  const enqueue: SerialQueue = createSerialQueue();

  const result = (entries: number, rebuilt: boolean, steps: number): ChangefeedPollResult =>
    Object.freeze({
      entries,
      after_seq: state.cursor.after_seq,
      high_water_commit_seq: state.highWater,
      rebuilt,
      halted: state.halted,
      steps,
    });

  const advanceTo = async (cursor: CursorState): Promise<void> => {
    if (cursor.after_seq === state.cursor.after_seq && cursor.bundle_sha === state.cursor.bundle_sha) return;
    state.cursor = assertCursorState(cursor, "changefeed cursor");
    state.highWater = Math.max(state.highWater, state.cursor.after_seq);
    if (options.handlers.on_cursor !== undefined) await options.handlers.on_cursor(state.cursor);
  };

  const snapshotRequest = (): LogSnapshotRequest => {
    if (options.snapshot_request !== undefined) return options.snapshot_request;
    const { outcomes: _outcomes, ...filter } = options.request;
    return filter;
  };

  const bootstrapInner = async (): Promise<ChangefeedPollResult> => {
    state.halted = false;
    const fromSeq = state.cursor.after_seq;
    const snap = await collectSnapshotPages(options.fetch_snapshot, snapshotRequest(), options.snapshot_options ?? {});
    const applied = await options.handlers.on_snapshot(snap.entries, {
      from_seq: fromSeq,
      to_seq: snap.snapshot_commit_seq,
      snapshot: true,
      bundle_sha: snap.bundle_sha,
    });
    if (!applied) {
      state.halted = true;
      return result(0, false, 0);
    }
    state.highWater = Math.max(state.highWater, snap.snapshot_commit_seq);
    await advanceTo({ after_seq: snap.snapshot_commit_seq, bundle_sha: snap.bundle_sha });
    return result(snap.entries.length, true, 0);
  };

  const flushSegment = async (segment: readonly ChangefeedEntry[]): Promise<boolean> => {
    if (segment.length === 0) return true;
    const last = segment[segment.length - 1];
    if (last === undefined) return true;
    const applied = await options.handlers.on_entries(segment, {
      from_seq: state.cursor.after_seq,
      to_seq: last.commit_seq,
      snapshot: false,
    });
    if (!applied) {
      state.halted = true;
      return false;
    }
    await advanceTo({ after_seq: Math.max(state.cursor.after_seq, last.commit_seq), bundle_sha: state.cursor.bundle_sha });
    return true;
  };

  const pollInner = async (): Promise<ChangefeedPollResult> => {
    if (state.halted || state.stopped) return result(0, false, 0);
    const tailReq: LogTailRequest = { ...options.request, after_seq: state.cursor.after_seq, limit: tailLimit };
    let rawTail: LogTailResponse;
    try {
      rawTail = await options.fetch_tail(tailReq);
    } catch (err) {
      if (!isCursorExpiredCore(err)) throw err;
      const decision = options.handlers.on_cursor_expired === undefined ? "rebuild" : await options.handlers.on_cursor_expired();
      if (decision === "halt") {
        state.halted = true;
        return result(0, false, 1);
      }
      if (decision !== "rebuild") throw contractError("changefeed on_cursor_expired must return rebuild or halt");
      const rebuilt = await bootstrapInner();
      return result(rebuilt.entries, rebuilt.rebuilt, 1);
    }
    const tail = decodeIpcResponse("log.tail", toJcsValue(rawTail));
    if (tail.high_water_commit_seq < state.cursor.after_seq)
      throw cursorExpired(
        `log.tail high_water_commit_seq ${tail.high_water_commit_seq} regressed below cursor ${state.cursor.after_seq}; re-bootstrap`,
      );
    state.highWater = Math.max(state.highWater, tail.high_water_commit_seq);
    let appliedEntries = 0;
    let rebuilt = false;
    let segment: ChangefeedEntry[] = [];
    const flushApplied = async (): Promise<boolean> => {
      const flushed = segment.length;
      if (!(await flushSegment(segment))) return false;
      appliedEntries += flushed;
      return true;
    };
    let previousSeq: number | undefined;
    for (const entry of tail.entries) {
      if (previousSeq !== undefined && entry.commit_seq < previousSeq)
        throw cursorExpired(`log.tail entries out of order at commit_seq ${entry.commit_seq} after ${previousSeq}; re-bootstrap`);
      previousSeq = entry.commit_seq;
      if (entry.commit_seq <= state.cursor.after_seq && segment.length === 0) continue;
      if (entry.kind === "bundle_changed") {
        if (!(await flushApplied())) return result(appliedEntries, rebuilt, 1);
        segment = [];
        const decision = await options.handlers.on_bundle_changed(entry, { cursor: state.cursor });
        if (decision === "halt") {
          state.halted = true;
          return result(appliedEntries, rebuilt, 1);
        }
        if (decision === "noop") {
          await advanceTo({ after_seq: Math.max(state.cursor.after_seq, entry.commit_seq), bundle_sha: entry.to_sha });
          continue;
        }
        if (decision !== "rebuild") throw contractError("changefeed on_bundle_changed must return rebuild, noop, or halt");
        const snapResult = await bootstrapInner();
        if (snapResult.halted) return result(appliedEntries, rebuilt, 1);
        if (state.cursor.after_seq < entry.commit_seq)
          throw cursorExpired(
            `log.snapshot snapshot_commit_seq ${state.cursor.after_seq} is below bundle_changed commit_seq ${entry.commit_seq}; re-bootstrap`,
          );
        rebuilt = true;
        continue;
      }
      segment.push(entry);
    }
    if (!(await flushApplied())) return result(appliedEntries, rebuilt, 1);
    if (!state.halted && tail.entries.length < tailLimit)
      await advanceTo({ after_seq: Math.max(state.cursor.after_seq, tail.high_water_commit_seq), bundle_sha: state.cursor.bundle_sha });
    return result(appliedEntries, rebuilt, 1);
  };

  const catchUpInner = async (maxSteps: number): Promise<ChangefeedPollResult> => {
    let entries = 0;
    let rebuilt = false;
    let steps = 0;
    while (steps < maxSteps) {
      const step = await pollInner();
      steps += step.steps;
      entries += step.entries;
      rebuilt = rebuilt || step.rebuilt;
      if (step.halted || state.stopped) break;
      if (step.entries === 0 && !step.rebuilt) break;
    }
    return result(entries, rebuilt, steps);
  };

  const sleepPoll = async (): Promise<void> => {
    if (options.sleep === undefined) throw contractError("changefeed poller start requires an injected sleep");
    await Promise.race([options.sleep(pollMs), stopSignal]);
  };

  const runLoop = async (): Promise<void> => {
    while (!state.stopped && !state.halted) {
      try {
        const step = await enqueue(pollInner);
        if (step.entries === 0 && !step.rebuilt && !state.stopped && !state.halted) await sleepPoll();
      } catch (err) {
        if (options.handlers.on_error !== undefined) {
          try {
            await options.handlers.on_error(err);
          } catch {
            void err;
          }
        }
        if (!state.stopped && !state.halted) {
          try {
            await sleepPoll();
          } catch {
            state.halted = true;
          }
        }
      }
    }
    state.running = false;
    loop = null;
  };

  return Object.freeze({
    cursor: (): CursorState => state.cursor,
    high_water_commit_seq: (): number => state.highWater,
    halted: (): boolean => state.halted,
    bootstrap: (): Promise<ChangefeedPollResult> => enqueue(bootstrapInner),
    poll_once: (): Promise<ChangefeedPollResult> => enqueue(pollInner),
    catch_up: (max_steps: number = DEFAULT_MAX_STEPS): Promise<ChangefeedPollResult> => {
      const steps = intOption(max_steps, "changefeed max_steps", 1, Number.MAX_SAFE_INTEGER);
      return enqueue(() => catchUpInner(steps));
    },
    reset: (cursor: CursorState): Promise<void> =>
      enqueue(async () => {
        const next = assertCursorState(cursor, "changefeed cursor");
        state.halted = false;
        state.highWater = Math.max(state.highWater, next.after_seq);
        await advanceTo(next);
      }),
    start: (): void => {
      if (state.running) return;
      if (options.sleep === undefined) throw contractError("changefeed poller start requires an injected sleep");
      state.stopped = false;
      [stopSignal] = [
        new Promise((resolvePromise) => {
          wakeStop = resolvePromise;
        }),
      ];
      state.running = true;
      [loop] = [runLoop()];
    },
    stop: async (): Promise<void> => {
      state.stopped = true;
      if (wakeStop !== null) wakeStop();
      if (loop !== null) await loop;
    },
  });
}
