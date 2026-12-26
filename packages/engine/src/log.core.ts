import {
  type ChangefeedBundleChangedEntry,
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  DiagCode,
  type JcsValue,
  type SchemaMetaMap,
  createCapcliError,
  isJcsObject,
  parseJcs,
} from "@capcli/protocol";
import type { JournalRow } from "./store.types.js";

/** Marker target for bundle_changed changefeed rows (cell_type/scope_key empty). */
export const BUNDLE_CHANGED_TARGET = "bundle.swap";

/**
 * Pure changefeed logic for log.snapshot / log.tail. The feed contains only
 * commit_seq-bearing journal rows: cell mutate/delete and bundle_changed.
 * Rows are post-redaction by construction (schema redaction + vault.scan
 * gate at commit); log.wire only decompresses post_state_zst.
 */

export const isBundleChangedRowCore = (row: JournalRow): boolean => row.target === BUNDLE_CHANGED_TARGET && row.cell_type === "";

/**
 * A cursor is expired when it predates the retained feed (rows it still
 * needs were archived away) or runs ahead of the kernel (restored older
 * database). after_seq 0 is the bootstrap cursor and never expires.
 */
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

/**
 * high_water_commit_seq for a tail page: when the scan reached the end of
 * the feed it advances to the kernel commit_seq even when filters matched
 * 0 rows; when the page filled, it stops at the last scanned row so the
 * next pull resumes exactly there.
 */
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
