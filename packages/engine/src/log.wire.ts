import {
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  DiagCode,
  type JcsValue,
  type LogSnapshotRequest,
  type LogSnapshotResponse,
  type LogTailRequest,
  type LogTailResponse,
  type SchemaMetaMap,
  type SchemaNode,
  createCapcliError,
  decodeUtf8,
  matchesMetaTagsCore,
  parseJcs,
} from "@capcli/protocol";
import { zstdDecompressBytesCapped } from "@capcli/runtime";
import { readSnapshotCells } from "./cell.wire.js";
import { type JournalTailFilter, readJournalTailRows, readMinRetainedCommitSeq } from "./journal.wire.js";
import {
  SNAPSHOT_PAGE_CAP,
  assertCursorLiveCore,
  assertMaxTaintCore,
  assertSnapshotLimitCore,
  cellSnapshotEntryCore,
  changefeedEntryCore,
  evictUntrustedEntryCore,
  highWaterCore,
  isBundleChangedRowCore,
  paginateSnapshotEntriesCore,
} from "./log.core.js";
import { redactSecrets } from "./schema-redact.core.js";
import { readRuntimeMeta } from "./store-meta.wire.js";
import { inReadTxn } from "./store-txn.wire.js";
import type { EngineStore, JournalRow } from "./store.types.js";
import { readActiveRegistry } from "./store.wire.js";

const MAX_POST_STATE_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_HISTORY_LIMIT = 100_000;

const postStateOf = (row: JournalRow): JcsValue | null => {
  if (row.post_state_zst === null || row.deleted_at !== null) return null;
  return parseJcs(decodeUtf8(zstdDecompressBytesCapped(row.post_state_zst, MAX_POST_STATE_BYTES)));
};

const metaOf = (store: EngineStore, row: JournalRow): SchemaMetaMap | undefined => readActiveRegistry(store)?.cells[row.cell_type]?.meta;

const toEntry = (store: EngineStore, row: JournalRow): ChangefeedEntry =>
  changefeedEntryCore(row, isBundleChangedRowCore(row) ? null : postStateOf(row), metaOf(store, row));

const snapshotPostState = (
  deletedAt: number | null,
  jsonState: string,
  stateSchema: SchemaNode | null | undefined,
  noRegistry: boolean,
): JcsValue | null => {
  if (deletedAt !== null) return null;
  const raw = parseJcs(jsonState);
  if (stateSchema != null) return redactSecrets(raw, stateSchema);
  return noRegistry ? raw : null;
};

const stateSnapshotEntries = (store: EngineStore, req: LogSnapshotRequest, snapshotCommitSeq: number): ChangefeedRowEntry[] => {
  const registry = readActiveRegistry(store);
  const cells = readSnapshotCells(store, {
    ...(req.cell_types !== undefined ? { cellTypes: req.cell_types } : {}),
    ...(req.scope_keys !== undefined ? { scopeKeys: req.scope_keys } : {}),
  });
  const entries: ChangefeedRowEntry[] = [];
  for (const cell of cells) {
    const registryCell = registry?.cells[cell.cell_type];
    const cellMeta = registryCell?.meta;
    if (!matchesMetaTagsCore(cellMeta, req.meta_tags)) continue;
    const postState = snapshotPostState(cell.deleted_at, cell.json_state, registryCell?.state_schema, registry === null);
    entries.push(cellSnapshotEntryCore(cell, snapshotCommitSeq, postState, cellMeta));
  }
  return entries;
};

const journalTailFilterOf = (
  req: Pick<LogTailRequest, "cell_types" | "scope_keys" | "outcomes">,
  afterSeq: number,
  limit: number,
): JournalTailFilter => ({
  afterSeq,
  limit,
  ...(req.cell_types !== undefined ? { cellTypes: req.cell_types } : {}),
  ...(req.scope_keys !== undefined ? { scopeKeys: req.scope_keys } : {}),
  ...(req.outcomes !== undefined ? { outcomes: req.outcomes } : {}),
});

const historySnapshotEntries = (store: EngineStore, req: LogSnapshotRequest, snapshotCommitSeq: number): ChangefeedRowEntry[] => {
  const fetched = readJournalTailRows(store, journalTailFilterOf(req, 0, SNAPSHOT_HISTORY_LIMIT + 1));
  if (fetched.length > SNAPSHOT_HISTORY_LIMIT)
    throw createCapcliError({
      code: DiagCode.E_CURSOR_EXPIRED,
      remedy: `log.snapshot history exceeds ${SNAPSHOT_HISTORY_LIMIT} journal rows; re-bootstrap via log.snapshot mode=state and follow log.tail`,
      culprit: "caller",
    });
  const rows = fetched.filter((row) => !isBundleChangedRowCore(row));
  const entries: ChangefeedRowEntry[] = [];
  for (const row of rows) {
    if ((row.commit_seq ?? 0) > snapshotCommitSeq) continue;
    const entry = toEntry(store, row);
    if (entry.kind !== "row") continue;
    if (!matchesMetaTagsCore(entry.meta, req.meta_tags)) continue;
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
): { readonly lastScannedSeq: number | null; readonly afterSeq: number } => {
  let lastScannedSeq: number | null = null;
  let afterSeq = req.after_seq;
  for (const row of rows) {
    lastScannedSeq = row.commit_seq;
    afterSeq = row.commit_seq ?? afterSeq;
    const entry = toEntry(store, row);
    if (entry.kind === "row" && !matchesMetaTagsCore(entry.meta, req.meta_tags)) continue;
    entries.push(evictUntrustedEntryCore(entry, req.max_taint));
    if (entries.length >= limit) break;
  }
  return { lastScannedSeq, afterSeq };
};

export function handleLogTail(store: EngineStore, req: LogTailRequest): LogTailResponse {
  assertMaxTaintCore(req.max_taint);
  if (!Number.isInteger(req.after_seq) || req.after_seq < 0)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `log.tail after_seq must be a non-negative integer, got ${JSON.stringify(req.after_seq)}`,
      culprit: "caller",
    });
  if (!Number.isInteger(req.limit) || req.limit < 1 || req.limit > 10_000)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `log.tail limit must be an integer 1..10000, got ${JSON.stringify(req.limit)}`,
      culprit: "caller",
    });
  return inReadTxn(store, () => handleLogTailInTxn(store, req));
}

function handleLogTailInTxn(store: EngineStore, req: LogTailRequest): LogTailResponse {
  const kernelCommitSeq = readRuntimeMeta(store).commit_seq;
  assertCursorLiveCore(req.after_seq, readMinRetainedCommitSeq(store), kernelCommitSeq);
  const limit = req.limit;
  const entries: ChangefeedEntry[] = [];
  let afterSeq = req.after_seq;
  let lastScannedSeq: number | null = null;
  let exhausted = false;
  while (entries.length < limit) {
    const batchLimit = req.meta_tags === undefined ? limit - entries.length : Math.max(limit, 100);
    const filter = journalTailFilterOf(req, afterSeq, batchLimit);
    const rows = readJournalTailRows(store, filter).filter((row) => (row.commit_seq ?? 0) <= kernelCommitSeq);
    if (rows.length === 0) {
      exhausted = true;
      break;
    }
    const scanned = scanTailBatch(store, rows, req, entries, limit);
    lastScannedSeq = scanned.lastScannedSeq;
    afterSeq = scanned.afterSeq;
    if (rows.length < batchLimit) {
      exhausted = entries.length < limit;
      break;
    }
  }
  return { entries, high_water_commit_seq: highWaterCore(kernelCommitSeq, lastScannedSeq, exhausted) };
}
