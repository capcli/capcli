import {
  type ChangefeedBundleChangedEntry,
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  type ClockFn,
  DiagCode,
  type InspectCorrSignal,
  type JcsValue,
  type LogSnapshotRequest,
  type LogSnapshotResponse,
  type LogTailRequest,
  type LogTailResponse,
  type SchemaMetaMap,
  type SchemaNode,
  type Taint,
  type WaitFailure,
  type WaitOutcome,
  canonicalizeJcs,
  cmpLex,
  decodeUtf8,
  failCore,
  isArrayOf,
  isJcsObject,
  isTxnTimeoutError,
  matchesMetaTagsCore,
  parseJcs,
} from "@capcli/protocol";
import { afterMs, nowMs, zstdDecompressBytesCapped } from "@capcli/runtime";
import { readSnapshotCells } from "./cell.wire.js";
import type { EngineStore } from "./engine.types.js";
import { readActiveRegistry } from "./instance.wire.js";
import { type JournalTailFilter, readJournalTailRows, readMinRetainedCommitSeq } from "./journal.wire.js";
import { redactSecrets } from "./registry.core.js";
import type { CellRow, JournalRow } from "./store-rows.types.js";
import { inReadTxn, readInFlightTurnCount, readRuntimeMeta, subscribeStoreCommit, withStoreDb } from "./store.wire.js";

export const BUNDLE_CHANGED_TARGET = "bundle.changed";

export const isBundleChangedRowCore = (row: JournalRow): boolean => row.target === BUNDLE_CHANGED_TARGET && row.cell_type === "";

const isCursorExpiredCore = (after_seq: number, minRetainedSeq: number | null, highWaterSeq: number): boolean => {
  if (after_seq <= 0) return false;
  if (after_seq > highWaterSeq) return true;
  return minRetainedSeq !== null && after_seq < minRetainedSeq - 1;
};

export const assertCursorLiveCore = (after_seq: number, minRetainedSeq: number | null, highWaterSeq: number): void => {
  if (isCursorExpiredCore(after_seq, minRetainedSeq, highWaterSeq))
    failCore(
      DiagCode.E_CURSOR_EXPIRED,
      `log cursor after_seq=${after_seq} expired (retained from ${minRetainedSeq ?? "none"}, high_water=${highWaterSeq}); re-bootstrap via log.snapshot`,
      "caller",
    );
};

export const highWaterCore = (kernelCommitSeq: number, lastScannedSeq: number | null, exhausted: boolean): number =>
  exhausted || lastScannedSeq === null ? kernelCommitSeq : lastScannedSeq;

const buildRowEntryCore = (
  commitSeq: number,
  seq: number,
  source: Pick<ChangefeedRowEntry, "state_epoch" | "schema_ver" | "cell_type" | "partition_key" | "scope_key" | "taint" | "deleted_at">,
  ctxTs: number,
  postState: JcsValue | null,
  meta: SchemaMetaMap | undefined,
): ChangefeedRowEntry => ({
  kind: "row",
  commit_seq: commitSeq,
  seq,
  state_epoch: source.state_epoch,
  schema_ver: source.schema_ver,
  cell_type: source.cell_type,
  partition_key: source.partition_key,
  scope_key: source.scope_key,
  taint: source.taint,
  deleted_at: source.deleted_at,
  ctx_ts: ctxTs,
  post_state: source.deleted_at !== null ? null : postState,
  ...(meta !== undefined ? { meta } : {}),
});

const rowEntryCore = (row: JournalRow, postState: JcsValue | null, meta: SchemaMetaMap | undefined): ChangefeedRowEntry =>
  buildRowEntryCore(row.commit_seq ?? 0, row.seq, row, row.ctx_ts, postState, meta);

export const cellSnapshotEntryCore = (
  cell: CellRow,
  snapshotCommitSeq: number,
  postState: JcsValue | null,
  meta: SchemaMetaMap | undefined,
): ChangefeedRowEntry => buildRowEntryCore(snapshotCommitSeq, snapshotCommitSeq, cell, cell.last_ts, postState, meta);

export const bundleChangedEntryCore = (row: JournalRow): ChangefeedBundleChangedEntry => {
  const fact = row.state_diff_json !== null ? parseJcs(row.state_diff_json) : null;
  if (!isJcsObject(fact) || typeof fact["to_sha"] !== "string" || typeof fact["schema_hash"] !== "string")
    failCore(DiagCode.E_SCHEMA_DRIFT, "corrupt bundle_changed journal row", "engine");
  return {
    kind: "bundle_changed",
    commit_seq: row.commit_seq ?? 0,
    from_sha: typeof fact["from_sha"] === "string" ? fact["from_sha"] : null,
    to_sha: fact["to_sha"],
    direction: fact["direction"] === "rollback" ? "rollback" : "forward",
    schema_hash: fact["schema_hash"],
  };
};

export const changefeedEntryCore = (row: JournalRow, postState: JcsValue | null, meta: SchemaMetaMap | undefined): ChangefeedEntry =>
  isBundleChangedRowCore(row) ? bundleChangedEntryCore(row) : rowEntryCore(row, postState, meta);

const assertMaxTaintCore = (maxTaint: Taint | undefined): void => {
  if (maxTaint !== undefined && maxTaint !== "clean" && maxTaint !== "untrusted")
    failCore(DiagCode.E_CONTRACT_VIOLATION, `max_taint must be "clean" or "untrusted", got ${JSON.stringify(maxTaint)}`, "caller");
};

const SNAPSHOT_PAGE_CAP = 10_000;

const assertSnapshotLimitCore = (limit: number | undefined): void => {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > SNAPSHOT_PAGE_CAP))
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      `log.snapshot limit must be an integer 1..${SNAPSHOT_PAGE_CAP}, got ${JSON.stringify(limit)}`,
      "caller",
    );
};

const evictUntrustedEntryCore = (entry: ChangefeedEntry, maxTaint: Taint | undefined): ChangefeedEntry =>
  maxTaint === "clean" && entry.kind === "row" && entry.taint === "untrusted" ? { ...entry, post_state: null } : entry;

type SnapshotCursorKey = readonly [string, string, string, number, number];

const snapshotKeyOf = (entry: ChangefeedRowEntry): SnapshotCursorKey => [
  entry.cell_type,
  entry.scope_key,
  entry.partition_key,
  entry.commit_seq,
  entry.seq,
];

const compareSnapshotKeys = (a: SnapshotCursorKey, b: SnapshotCursorKey): number =>
  cmpLex(a[0], b[0]) || cmpLex(a[1], b[1]) || cmpLex(a[2], b[2]) || a[3] - b[3] || a[4] - b[4];

const isNonNegativeInt = (value: JcsValue | undefined): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

const cursorKeyOf = (
  cell_type: JcsValue | undefined,
  scope_key: JcsValue | undefined,
  partition_key: JcsValue | undefined,
  commitSeq: JcsValue | undefined,
  seq: JcsValue | undefined,
): SnapshotCursorKey | null =>
  typeof cell_type === "string" &&
  typeof scope_key === "string" &&
  typeof partition_key === "string" &&
  isNonNegativeInt(commitSeq) &&
  isNonNegativeInt(seq)
    ? [cell_type, scope_key, partition_key, commitSeq, seq]
    : null;

const parseSnapshotCursorCore = (afterKey: string): SnapshotCursorKey => {
  let parsed: JcsValue;
  try {
    parsed = parseJcs(afterKey);
  } catch {
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      "log.snapshot after_key is not a valid snapshot cursor; restart pagination without after_key",
      "caller",
    );
  }
  if (!isArrayOf(parsed) || parsed.length !== 5)
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      "log.snapshot after_key is not a valid snapshot cursor; restart pagination without after_key",
      "caller",
    );
  const key = cursorKeyOf(parsed[0], parsed[1], parsed[2], parsed[3], parsed[4]);
  if (key === null || canonicalizeJcs(parsed) !== afterKey)
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      "log.snapshot after_key is not a valid snapshot cursor; restart pagination without after_key",
      "caller",
    );
  return key;
};

interface SnapshotPageCore {
  readonly entries: readonly ChangefeedRowEntry[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

const paginateSnapshotEntriesCore = (
  entries: readonly ChangefeedRowEntry[],
  limit: number,
  afterKey: string | undefined,
): SnapshotPageCore => {
  const cursor = afterKey === undefined ? null : parseSnapshotCursorCore(afterKey);
  const ordered = [...entries].sort((a, b) => compareSnapshotKeys(snapshotKeyOf(a), snapshotKeyOf(b)));
  const remaining = cursor === null ? ordered : ordered.filter((entry) => compareSnapshotKeys(snapshotKeyOf(entry), cursor) > 0);
  const page = remaining.slice(0, limit);
  const hasMore = remaining.length > page.length;
  const last = page[page.length - 1];
  return {
    entries: page,
    hasMore,
    nextCursor: hasMore && last !== undefined ? canonicalizeJcs([...snapshotKeyOf(last)]) : null,
  };
};

const MAX_POST_STATE_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_HISTORY_LIMIT = 100_000;

const postStateOf = (row: JournalRow): JcsValue | null => {
  if (row.post_state_zst === null || row.deleted_at !== null) return null;
  return parseJcs(decodeUtf8(zstdDecompressBytesCapped(row.post_state_zst, MAX_POST_STATE_BYTES)));
};

const metaOf = (store: EngineStore, row: JournalRow): SchemaMetaMap | undefined => readActiveRegistry(store)?.cells[row.cell_type]?.meta;

const entryAfterCheapFilters = (
  store: EngineStore,
  row: JournalRow,
  metaTags: LogTailRequest["meta_tags"],
  maxTaint: Taint | undefined,
): ChangefeedEntry | null => {
  if (isBundleChangedRowCore(row)) return bundleChangedEntryCore(row);
  const meta = metaOf(store, row);
  if (!matchesMetaTagsCore(meta, metaTags)) return null;
  const postState = maxTaint === "clean" && row.taint === "untrusted" ? null : postStateOf(row);
  return rowEntryCore(row, postState, meta);
};

const snapshotPostState = (
  deletedAt: number | null,
  json_state: string,
  state_schema: SchemaNode | null | undefined,
  noRegistry: boolean,
): JcsValue | null => {
  if (deletedAt !== null) return null;
  const raw = parseJcs(json_state);
  if (state_schema != null) return redactSecrets(raw, state_schema);
  return noRegistry ? raw : null;
};

const stateSnapshotEntries = (store: EngineStore, req: LogSnapshotRequest, snapshotCommitSeq: number): ChangefeedRowEntry[] => {
  const registry = readActiveRegistry(store);
  const cells = readSnapshotCells(store, {
    ...(req.cell_types !== undefined ? { cell_types: req.cell_types } : {}),
    ...(req.scope_keys !== undefined ? { scope_keys: req.scope_keys } : {}),
  });
  const entries: ChangefeedRowEntry[] = [];
  for (const cell of cells) {
    const registryCell = registry?.cells[cell.cell_type];
    const cellMeta = registryCell?.meta;
    if (!matchesMetaTagsCore(cellMeta, req.meta_tags)) continue;
    if (req.max_taint === "clean" && cell.taint === "untrusted") continue;
    const postState = snapshotPostState(cell.deleted_at, cell.json_state, registryCell?.state_schema, registry === null);
    entries.push(cellSnapshotEntryCore(cell, snapshotCommitSeq, postState, cellMeta));
  }
  return entries;
};

const journalTailFilterOf = (
  req: Pick<LogTailRequest, "cell_types" | "scope_keys" | "outcomes">,
  after_seq: number,
  limit: number,
): JournalTailFilter => ({
  after_seq,
  limit,
  ...(req.cell_types !== undefined ? { cell_types: req.cell_types } : {}),
  ...(req.scope_keys !== undefined ? { scope_keys: req.scope_keys } : {}),
  ...(req.outcomes !== undefined ? { outcomes: req.outcomes } : {}),
});

const historySnapshotEntries = (store: EngineStore, req: LogSnapshotRequest, snapshotCommitSeq: number): ChangefeedRowEntry[] => {
  const fetched = readJournalTailRows(store, journalTailFilterOf(req, 0, SNAPSHOT_HISTORY_LIMIT + 1));
  if (fetched.length > SNAPSHOT_HISTORY_LIMIT)
    failCore(
      DiagCode.E_CURSOR_EXPIRED,
      `log.snapshot history exceeds ${SNAPSHOT_HISTORY_LIMIT} journal rows; re-bootstrap via log.snapshot mode=state and follow log.tail`,
      "caller",
    );
  const rows = fetched.filter((row) => !isBundleChangedRowCore(row));
  const entries: ChangefeedRowEntry[] = [];
  for (const row of rows) {
    if ((row.commit_seq ?? 0) > snapshotCommitSeq) continue;
    const entry = entryAfterCheapFilters(store, row, req.meta_tags, req.max_taint);
    if (entry === null || entry.kind !== "row") continue;
    entries.push(entry);
  }
  return entries;
};

export function handleLogSnapshot(store: EngineStore, req: LogSnapshotRequest): LogSnapshotResponse {
  assertMaxTaintCore(req.max_taint);
  assertSnapshotLimitCore(req.limit);
  return inReadTxn(store, () => handleLogSnapshotInTxn(store, req));
}

function handleLogSnapshotInTxn(store: EngineStore, req: LogSnapshotRequest): LogSnapshotResponse {
  const meta = readRuntimeMeta(store);
  const collected =
    req.mode === "state" ? stateSnapshotEntries(store, req, meta.commit_seq) : historySnapshotEntries(store, req, meta.commit_seq);
  const visible = req.max_taint === "clean" ? collected.filter((entry) => entry.taint !== "untrusted") : collected;
  const page = paginateSnapshotEntriesCore(visible, req.limit ?? SNAPSHOT_PAGE_CAP, req.after_key);
  return {
    entries: page.entries,
    snapshot_commit_seq: meta.commit_seq,
    bundle_sha: meta.active_bundle_sha,
    has_more: page.hasMore,
    next_cursor: page.nextCursor,
  };
}

const scanTailBatch = (
  store: EngineStore,
  rows: readonly JournalRow[],
  req: LogTailRequest,
  entries: ChangefeedEntry[],
  limit: number,
): { readonly lastScannedSeq: number | null; readonly after_seq: number } => {
  let lastScannedSeq: number | null = null;
  let after_seq = req.after_seq;
  for (const row of rows) {
    lastScannedSeq = row.commit_seq;
    after_seq = row.commit_seq ?? after_seq;
    const entry = entryAfterCheapFilters(store, row, req.meta_tags, req.max_taint);
    if (entry === null) continue;
    entries.push(evictUntrustedEntryCore(entry, req.max_taint));
    if (entries.length >= limit) break;
  }
  return { lastScannedSeq, after_seq };
};

export function handleLogTail(store: EngineStore, req: LogTailRequest): LogTailResponse {
  assertMaxTaintCore(req.max_taint);
  if (!Number.isInteger(req.after_seq) || req.after_seq < 0)
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      `log.tail after_seq must be a non-negative integer, got ${JSON.stringify(req.after_seq)}`,
      "caller",
    );
  if (!Number.isInteger(req.limit) || req.limit < 1 || req.limit > 10_000)
    failCore(DiagCode.E_CONTRACT_VIOLATION, `log.tail limit must be an integer 1..10000, got ${JSON.stringify(req.limit)}`, "caller");
  return inReadTxn(store, () => handleLogTailInTxn(store, req));
}

function handleLogTailInTxn(store: EngineStore, req: LogTailRequest): LogTailResponse {
  const kernelCommitSeq = readRuntimeMeta(store).commit_seq;
  assertCursorLiveCore(req.after_seq, readMinRetainedCommitSeq(store), kernelCommitSeq);
  const limit = req.limit;
  const entries: ChangefeedEntry[] = [];
  let after_seq = req.after_seq;
  let lastScannedSeq: number | null = null;
  let exhausted = false;
  while (entries.length < limit) {
    const batchLimit = req.meta_tags === undefined ? limit - entries.length : Math.max(limit, 100);
    const filter = journalTailFilterOf(req, after_seq, batchLimit);
    const rows = readJournalTailRows(store, filter).filter((row) => (row.commit_seq ?? 0) <= kernelCommitSeq);
    if (rows.length === 0) {
      exhausted = true;
      break;
    }
    const scanned = scanTailBatch(store, rows, req, entries, limit);
    lastScannedSeq = scanned.lastScannedSeq;
    after_seq = scanned.after_seq;
    if (rows.length < batchLimit) {
      exhausted = entries.length < limit;
      break;
    }
  }
  return { entries, high_water_commit_seq: highWaterCore(kernelCommitSeq, lastScannedSeq, exhausted) };
}

export async function waitForCondition<T>(
  store: EngineStore,
  pred: () => T | null,
  timeoutMs: number,
  clock: ClockFn = nowMs,
): Promise<T | null> {
  const deadline = clock() + timeoutMs;
  for (;;) {
    const hit = pred();
    if (hit !== null) return hit;
    const remaining = deadline - clock();
    if (remaining <= 0) return pred();
    await waitForStoreCommit(store, Math.min(remaining, 250));
  }
}

function waitForStoreCommit(store: EngineStore, sliceMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      unsubscribe();
      timer.cancel();
      resolve();
    };
    const unsubscribe = subscribeStoreCommit(store, finish);
    const timer = afterMs(sliceMs, finish);
  });
}

interface CorrSnapshot {
  readonly rows: readonly WaitSignalRow[];
  readonly ioStatuses: readonly string[];
}

const readCorrSnapshot = (store: EngineStore, corr_id: string, scope_key: string): CorrSnapshot =>
  withStoreDb(store, "ro", (db) => ({
    rows: db.all<WaitSignalRow>(
      "SELECT s.id, s.target, s.status, s.attempts, s.deliver_at, s.leased_until, j.error_code, j.effects_json, j.logs_json FROM signals s LEFT JOIN journal j ON s.status IN ('dlq', 'expired', 'cancelled_revoked') AND j.seq = (SELECT MAX(j2.seq) FROM journal j2 WHERE j2.signal_id = s.id) WHERE s.corr_id = ? AND (? = '*' OR s.scope_key = ?)",
      [corr_id, scope_key, scope_key],
    ),
    ioStatuses: db
      .all<{ status: string }>(
        "SELECT status FROM io_outbox WHERE signal_id IN (SELECT id FROM signals WHERE corr_id = ? AND (? = '*' OR scope_key = ?))",
        [corr_id, scope_key, scope_key],
      )
      .map((r) => r.status),
  }));

export async function waitCorrSettled(
  store: EngineStore,
  corr_id: string,
  scope_key: string,
  timeoutMs: number,
  clockFn: ClockFn = nowMs,
): Promise<WaitOutcome> {
  const deadline = clockFn() + timeoutMs;
  const holder: { snapshot: CorrSnapshot | null } = { snapshot: null };
  const outcome = await waitForCondition(
    store,
    () => {
      try {
        holder.snapshot = readCorrSnapshot(store, corr_id, scope_key);
      } catch (err) {
        if (!isTxnTimeoutError(err)) throw err;
        return null;
      }
      return classifyWaitOutcomeCore(holder.snapshot.rows, holder.snapshot.ioStatuses, clockFn(), deadline);
    },
    timeoutMs,
    clockFn,
  );
  if (outcome !== null) return outcome;
  const rows = holder.snapshot?.rows ?? [];
  return (
    classifyWaitOutcomeCore(rows, holder.snapshot?.ioStatuses ?? [], clockFn(), deadline) ?? {
      status: "timeout",
      failures: [],
      reason: "database_locked",
      retry_after_ms: 1_000,
    }
  );
}

export async function waitForInFlightTurnsDrained(store: EngineStore, timeoutMs: number, clockFn: ClockFn = nowMs): Promise<boolean> {
  return (await waitForCondition(store, () => (readInFlightTurnCount(store) === 0 ? true : null), timeoutMs, clockFn)) === true;
}

export interface WaitSignalRow extends Omit<InspectCorrSignal, "signal_id" | "leased_until"> {
  readonly id: string;
  readonly leased_until?: number | null;
  readonly error_code: string | null;
  readonly effects_json: string | null;
  readonly logs_json: string | null;
}

const parseJsonOrNull = (raw: string | null): JcsValue | null => {
  if (raw === null) return null;
  try {
    return parseJcs(raw);
  } catch {
    return null;
  }
};

const failReasonOf = (effectsJson: string | null): string | undefined => {
  const effects = parseJsonOrNull(effectsJson);
  if (!isArrayOf(effects)) return undefined;
  for (const effect of effects) {
    if (!isJcsObject(effect) || effect["kind"] !== "Fail") continue;
    const reason = effect["terminal_reason"];
    if (typeof reason === "string" && reason.length > 0) return reason;
  }
  return undefined;
};

const logReasonOf = (logsJson: string | null): string | undefined => {
  const logs = parseJsonOrNull(logsJson);
  if (!isArrayOf(logs)) return undefined;
  const first = logs[0];
  return typeof first === "string" && first.length > 0 ? first : undefined;
};

const failureOf = (row: WaitSignalRow): WaitFailure => {
  const reason = failReasonOf(row.effects_json) ?? logReasonOf(row.logs_json);
  return {
    signal_id: row.id,
    target: row.target,
    signal_status: row.status,
    attempts: row.attempts,
    ...(row.error_code !== null && row.error_code.length > 0 ? { error_code: row.error_code } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
};

const failuresOf = (rows: readonly WaitSignalRow[], statuses: readonly string[]): readonly WaitFailure[] =>
  rows.filter((r) => statuses.includes(r.status)).map(failureOf);

const backoffOutcomeOf = (rows: readonly WaitSignalRow[], ioBlocking: boolean, nowMs: number): WaitOutcome | null => {
  const queued = rows.filter((r) => r.status === "queued");
  if (ioBlocking || queued.length === 0 || rows.some((r) => r.status === "leased")) return null;
  if (!queued.every((r) => r.deliver_at > nowMs + 250)) return null;
  return { status: "parked_backoff", failures: [], next_deliver_at: Math.min(...queued.map((r) => r.deliver_at)) };
};

const timeoutOutcomeOf = (
  rows: readonly WaitSignalRow[],
  ioStatuses: readonly string[],
  ioBlocking: boolean,
  nowMs: number,
): WaitOutcome => {
  const leased = rows.filter((r) => r.status === "leased");
  const leaseExpiry = leased.reduce<number | null>(
    (acc, r) => (typeof r.leased_until === "number" ? Math.max(acc ?? 0, r.leased_until) : acc),
    null,
  );
  if (leased.length > 0 || ioStatuses.includes("in_flight")) {
    return {
      status: "timeout",
      failures: leased.map(failureOf),
      reason: "leased_stranded",
      ...(leaseExpiry !== null ? { lease_expires_at: leaseExpiry, retry_after_ms: Math.max(0, leaseExpiry - nowMs) } : {}),
    };
  }
  const queued = rows.filter((r) => r.status === "queued");
  if (queued.length > 0) {
    const nextDeliver = Math.min(...queued.map((r) => r.deliver_at));
    return {
      status: "timeout",
      failures: [],
      reason: nextDeliver > nowMs ? "queued_backoff" : "queued_no_dispatcher",
      next_deliver_at: nextDeliver,
      retry_after_ms: Math.max(0, nextDeliver - nowMs),
    };
  }
  if (ioBlocking) return { status: "timeout", failures: [], reason: "io_pending" };
  return { status: "timeout", failures: [], reason: "unsettled" };
};

export function classifyWaitOutcomeCore(
  rows: readonly WaitSignalRow[],
  ioStatuses: readonly string[],
  nowMs: number,
  deadlineMs: number,
): WaitOutcome | null {
  if (rows.length === 0)
    return {
      status: "rejected",
      failures: [{ signal_id: "", target: "", signal_status: "missing", attempts: 0, reason: "no signals found for correlation" }],
    };
  const dlq = failuresOf(rows, ["dlq"]);
  if (dlq.length > 0) return { status: "dead_lettered", failures: dlq };
  const rejected = failuresOf(rows, ["expired", "cancelled_revoked"]);
  if (rejected.length > 0) return { status: "rejected", failures: rejected };
  if (rows.some((r) => r.status === "ambiguous") || ioStatuses.includes("ambiguous")) return { status: "parked_gate", failures: [] };
  const ioBlocking = ioStatuses.some((s) => s === "pending" || s === "in_flight");
  if (!ioBlocking && rows.every((r) => r.status === "committed" || r.status === "cancelled")) return { status: "settled", failures: [] };
  const backoff = backoffOutcomeOf(rows, ioBlocking, nowMs);
  if (backoff !== null) return backoff;
  if (nowMs >= deadlineMs) return timeoutOutcomeOf(rows, ioStatuses, ioBlocking, nowMs);
  return null;
}
