import {
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  type JcsValue,
  type LogSnapshotRequest,
  type LogSnapshotResponse,
  type LogTailRequest,
  type LogTailResponse,
  type SchemaMetaMap,
  decodeUtf8,
  parseJcs,
} from "@capcli/protocol";
import { zstdDecompressBytesCapped } from "@capcli/runtime";
import { readSnapshotCells } from "./cell.wire.js";
import { type JournalTailFilter, readJournalTailRows, readMinRetainedCommitSeq } from "./journal.wire.js";
import {
  assertCursorLiveCore,
  cellSnapshotEntryCore,
  changefeedEntryCore,
  highWaterCore,
  isBundleChangedRowCore,
  matchesMetaTagsCore,
} from "./log.core.js";
import { readRuntimeMeta } from "./store-meta.wire.js";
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

const stateSnapshotEntries = (store: EngineStore, req: LogSnapshotRequest, snapshotCommitSeq: number): ChangefeedRowEntry[] => {
  const registry = readActiveRegistry(store);
  const cells = readSnapshotCells(store, {
    ...(req.cell_types !== undefined ? { cellTypes: req.cell_types } : {}),
    ...(req.scope_keys !== undefined ? { scopeKeys: req.scope_keys } : {}),
  });
  const entries: ChangefeedRowEntry[] = [];
  for (const cell of cells) {
    const cellMeta = registry?.cells[cell.cell_type]?.meta;
    if (!matchesMetaTagsCore(cellMeta, req.meta_tags)) continue;
    entries.push(cellSnapshotEntryCore(cell, snapshotCommitSeq, cell.deleted_at !== null ? null : parseJcs(cell.json_state), cellMeta));
  }
  return entries;
};

const historySnapshotEntries = (store: EngineStore, req: LogSnapshotRequest, snapshotCommitSeq: number): ChangefeedRowEntry[] => {
  const rows = readJournalTailRows(store, {
    afterSeq: 0,
    limit: SNAPSHOT_HISTORY_LIMIT,
    ...(req.cell_types !== undefined ? { cellTypes: req.cell_types } : {}),
    ...(req.scope_keys !== undefined ? { scopeKeys: req.scope_keys } : {}),
  }).filter((row) => !isBundleChangedRowCore(row));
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
  const meta = readRuntimeMeta(store);
  const entries =
    req.mode === "state" ? stateSnapshotEntries(store, req, meta.commit_seq) : historySnapshotEntries(store, req, meta.commit_seq);
  return { entries, snapshot_commit_seq: meta.commit_seq, bundle_sha: meta.active_bundle_sha };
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
    entries.push(entry);
    if (entries.length >= limit) break;
  }
  return { lastScannedSeq, afterSeq };
};

export function handleLogTail(store: EngineStore, req: LogTailRequest): LogTailResponse {
  const kernelCommitSeq = readRuntimeMeta(store).commit_seq;
  assertCursorLiveCore(req.after_seq, readMinRetainedCommitSeq(store), kernelCommitSeq);
  const limit = Math.max(1, Math.min(10_000, Math.trunc(req.limit)));
  const entries: ChangefeedEntry[] = [];
  let afterSeq = req.after_seq;
  let lastScannedSeq: number | null = null;
  let exhausted = false;
  while (entries.length < limit) {
    const batchLimit = req.meta_tags === undefined ? limit - entries.length : Math.max(limit, 100);
    const filter: JournalTailFilter = {
      afterSeq,
      limit: batchLimit,
      ...(req.cell_types !== undefined ? { cellTypes: req.cell_types } : {}),
      ...(req.scope_keys !== undefined ? { scopeKeys: req.scope_keys } : {}),
      ...(req.outcomes !== undefined ? { outcomes: req.outcomes } : {}),
    };
    const rows = readJournalTailRows(store, filter);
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
