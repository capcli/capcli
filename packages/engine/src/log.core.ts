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
