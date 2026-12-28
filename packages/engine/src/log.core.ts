import {
  type ChangefeedBundleChangedEntry,
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  DiagCode,
  type JcsValue,
  type SchemaMetaMap,
  canonicalizeJcs,
  cmpLex,
  createCapcliError,
  isArrayOf,
  isJcsObject,
  parseJcs,
} from "@capcli/protocol";
import type { CellRow, JournalRow } from "./store.types.js";

export const BUNDLE_CHANGED_TARGET = "bundle.swap";

export const isBundleChangedRowCore = (row: JournalRow): boolean => row.target === BUNDLE_CHANGED_TARGET && row.cell_type === "";

export const isCursorExpiredCore = (afterSeq: number, minRetainedSeq: number | null, highWaterSeq: number): boolean => {
  if (afterSeq <= 0) return false;
  if (afterSeq > highWaterSeq) return true;
  return minRetainedSeq !== null && afterSeq < minRetainedSeq - 1;
};

export const assertCursorLiveCore = (afterSeq: number, minRetainedSeq: number | null, highWaterSeq: number): void => {
  if (isCursorExpiredCore(afterSeq, minRetainedSeq, highWaterSeq))
    throw createCapcliError({
      code: DiagCode.E_CURSOR_EXPIRED,
      remedy: `log cursor after_seq=${afterSeq} expired (retained from ${minRetainedSeq ?? "none"}, high_water=${highWaterSeq}); re-bootstrap via log.snapshot`,
      culprit: "caller",
    });
};

export const highWaterCore = (kernelCommitSeq: number, lastScannedSeq: number | null, exhausted: boolean): number =>
  exhausted || lastScannedSeq === null ? kernelCommitSeq : lastScannedSeq;

export const matchesMetaTagsCore = (meta: SchemaMetaMap | undefined, tags: SchemaMetaMap | undefined): boolean => {
  if (tags === undefined) return true;
  if (meta === undefined) return false;
  return Object.entries(tags).every(([key, value]) => meta[key] === value);
};

export const rowEntryCore = (row: JournalRow, postState: JcsValue | null, meta: SchemaMetaMap | undefined): ChangefeedRowEntry => ({
  kind: "row",
  commit_seq: row.commit_seq ?? 0,
  seq: row.seq,
  state_epoch: row.state_epoch,
  schema_ver: row.schema_ver,
  cell_type: row.cell_type,
  partition_key: row.partition_key,
  scope_key: row.scope_key,
  taint: row.taint,
  deleted_at: row.deleted_at,
  ctx_ts: row.ctx_ts,
  post_state: row.deleted_at !== null ? null : postState,
  ...(meta !== undefined ? { meta } : {}),
});

export const cellSnapshotEntryCore = (
  cell: CellRow,
  snapshotCommitSeq: number,
  postState: JcsValue | null,
  meta: SchemaMetaMap | undefined,
): ChangefeedRowEntry => ({
  kind: "row",
  commit_seq: snapshotCommitSeq,
  seq: snapshotCommitSeq,
  state_epoch: cell.state_epoch,
  schema_ver: cell.schema_ver,
  cell_type: cell.cell_type,
  partition_key: cell.partition_key,
  scope_key: cell.scope_key,
  taint: cell.taint,
  deleted_at: cell.deleted_at,
  ctx_ts: cell.last_ts,
  post_state: cell.deleted_at !== null ? null : postState,
  ...(meta !== undefined ? { meta } : {}),
});

export const bundleChangedEntryCore = (row: JournalRow): ChangefeedBundleChangedEntry => {
  const fact = row.state_diff_json !== null ? parseJcs(row.state_diff_json) : null;
  if (!isJcsObject(fact) || typeof fact["to_sha"] !== "string" || typeof fact["schema_hash"] !== "string")
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt bundle_changed journal row", culprit: "engine" });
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

type LogMaxTaint = "clean" | "untrusted";

export const assertMaxTaintCore = (maxTaint: LogMaxTaint | undefined): void => {
  if (maxTaint !== undefined && maxTaint !== "clean" && maxTaint !== "untrusted")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `max_taint must be "clean" or "untrusted", got ${JSON.stringify(maxTaint)}`,
      culprit: "caller",
    });
};

export const assertSnapshotLimitCore = (limit: number | undefined): void => {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `log.snapshot limit must be a positive integer, got ${JSON.stringify(limit)}`,
      culprit: "caller",
    });
};

export const evictUntrustedEntryCore = (entry: ChangefeedEntry, maxTaint: LogMaxTaint | undefined): ChangefeedEntry =>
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

const malformedCursor = (): never => {
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: "log.snapshot after_key is not a valid snapshot cursor; restart pagination without after_key",
    culprit: "caller",
  });
};

const isNonNegativeInt = (value: JcsValue | undefined): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

const cursorKeyOf = (
  cellType: JcsValue | undefined,
  scopeKey: JcsValue | undefined,
  partitionKey: JcsValue | undefined,
  commitSeq: JcsValue | undefined,
  seq: JcsValue | undefined,
): SnapshotCursorKey | null =>
  typeof cellType === "string" &&
  typeof scopeKey === "string" &&
  typeof partitionKey === "string" &&
  isNonNegativeInt(commitSeq) &&
  isNonNegativeInt(seq)
    ? [cellType, scopeKey, partitionKey, commitSeq, seq]
    : null;

const parseSnapshotCursorCore = (afterKey: string): SnapshotCursorKey => {
  let parsed: JcsValue;
  try {
    parsed = parseJcs(afterKey);
  } catch {
    return malformedCursor();
  }
  if (!isArrayOf(parsed) || parsed.length !== 5) return malformedCursor();
  const key = cursorKeyOf(parsed[0], parsed[1], parsed[2], parsed[3], parsed[4]);
  if (key === null || canonicalizeJcs(parsed) !== afterKey) return malformedCursor();
  return key;
};

interface SnapshotPageCore {
  readonly entries: readonly ChangefeedRowEntry[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

export const paginateSnapshotEntriesCore = (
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

export const afterSnapshotCursorCore = (entries: readonly ChangefeedRowEntry[], afterKey: string): readonly ChangefeedRowEntry[] => {
  const cursor = parseSnapshotCursorCore(afterKey);
  return [...entries]
    .sort((a, b) => compareSnapshotKeys(snapshotKeyOf(a), snapshotKeyOf(b)))
    .filter((entry) => compareSnapshotKeys(snapshotKeyOf(entry), cursor) > 0);
};
